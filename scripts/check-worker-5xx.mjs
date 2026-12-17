#!/usr/bin/env node
/**
 * Sonda activa + alerta de tasa 5xx del Worker (`photos-api`) según docs/ops/SLO.md (< 0.5 %).
 *
 * 1. Verifica en vivo `GET /health` y `GET /version` contra `API_URL` (por defecto producción).
 * 2. Si `CLOUDFLARE_API_TOKEN` y `CLOUDFLARE_ACCOUNT_ID` están definidos, consulta
 *    `workersInvocationsAdaptive` en la GraphQL Analytics API de Cloudflare para la última
 *    ventana (`--window-minutes`, por defecto 60 min; 1440 min en corrida diaria) y falla con
 *    `exit 1` si la tasa de errores supera el SLO (0.5 %).
 *    Con `--require-analytics` falla también si faltan las credenciales o el permiso
 *    `Account Analytics:Read`.
 */
import { evaluateWorker5xxSlo } from "./lib/ops-alerts.mjs";

const args = process.argv.slice(2);
const argValue = (flag, fallback) => {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
};

const apiUrl = argValue(
  "--api-url",
  process.env.API_URL || "https://photos-api.luis-sg9915.workers.dev",
).replace(/\/+$/, "");
const scriptName = argValue("--script", process.env.WORKER_SCRIPT_NAME || "photos-api");
const windowMinutes = Number(argValue("--window-minutes", "60")) || 60;
const maxErrorRate = Number(argValue("--max-error-rate", "0.005")) || 0.005;
const requireAnalytics = args.includes("--require-analytics");

async function checkLiveEndpoints() {
  for (const endpoint of ["/health", "/version"]) {
    const url = `${apiUrl}${endpoint}`;
    const t0 = Date.now();
    const res = await fetch(url, { headers: { accept: "application/json" } });
    const ms = Date.now() - t0;
    if (!res.ok) {
      throw new Error(`Sonda viva falló en ${url}: HTTP ${res.status} (${ms} ms)`);
    }
    const body = await res.json();
    if (!body?.ok) {
      throw new Error(`Respuesta inesperada en ${url}: ${JSON.stringify(body)}`);
    }
    console.log(`[5xx-check] ✓ ${endpoint} HTTP ${res.status} (${ms} ms)`);
  }
}

async function queryCloudflareWorkerAnalytics(accountId, apiToken) {
  const now = new Date();
  const since = new Date(now.getTime() - windowMinutes * 60_000);
  const query = `
    query WorkerSlo($accountTag: string!, $scriptName: string!, $since: Time!, $until: Time!) {
      viewer {
        accounts(filter: { accountTag: $accountTag }) {
          workersInvocationsAdaptive(
            limit: 1000
            filter: {
              scriptName: $scriptName
              datetime_geq: $since
              datetime_leq: $until
            }
          ) {
            sum {
              requests
              errors
            }
            dimensions {
              status
            }
          }
        }
      }
    }
  `;

  const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      query,
      variables: {
        accountTag: accountId,
        scriptName,
        since: since.toISOString(),
        until: now.toISOString(),
      },
    }),
  });

  if (!res.ok) {
    throw new Error(`Cloudflare GraphQL API respondió HTTP ${res.status}`);
  }
  const payload = await res.json();
  if (payload.errors?.length) {
    throw new Error(`Cloudflare GraphQL error: ${payload.errors.map((e) => e.message).join("; ")}`);
  }
  return payload.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive ?? [];
}

try {
  await checkLiveEndpoints();

  const token = process.env.CLOUDFLARE_API_TOKEN;
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;

  if (!token || !accountId) {
    if (requireAnalytics) {
      console.error(
        "::error::Faltan CLOUDFLARE_API_TOKEN o CLOUDFLARE_ACCOUNT_ID para consultar métricas 5xx.",
      );
      process.exit(1);
    }
    console.log(
      "[5xx-check] Métricas GraphQL omitidas (sin CLOUDFLARE_API_TOKEN/CLOUDFLARE_ACCOUNT_ID en entorno local).",
    );
    process.exit(0);
  }

  const groups = await queryCloudflareWorkerAnalytics(accountId, token);
  const verdict = evaluateWorker5xxSlo(groups, { maxErrorRate });
  console.log(
    `[5xx-check] Ventana ${windowMinutes} min (${scriptName}): requests=${verdict.requests}, errors=${verdict.errors}, rate=${(verdict.errorRate * 100).toFixed(3)}% (SLO <= ${(maxErrorRate * 100).toFixed(2)}%)`,
  );

  if (!verdict.ok) {
    for (const f of verdict.failures) console.error(`::error::${f}`);
    process.exit(1);
  }
  console.log("[5xx-check] ✓ SLO de errores 5xx dentro de umbral.");
} catch (err) {
  console.error(`::error::${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
