/**
 * Reglas puras de evaluación de SLOs y alertas operativas (H1.7 / H2.1 · docs/ops/SLO.md):
 *  1. Latido del cron (`cron_last_run` <= 26 h y `ok === true`).
 *  2. Integridad y deriva de cuota D1/R2 (`drift_bytes === 0`, sin duplicados sha256,
 *     sin backlog vencido sin purgar y sin huérfanos R2 sobre el umbral).
 *  3. Tasa de errores 5xx del Worker (`errorRate <= 0.5%` en Cloudflare Workers Analytics
 *     y sonda HTTP viva a `/health` y `/version`).
 */

const HOUR_MS = 3_600_000;

/**
 * Evalúa el estado del latido `system_state.cron_last_run`.
 */
export function evaluateCronHeartbeat(rawValue, { now = Date.now(), maxAgeHours = 26 } = {}) {
  const failures = [];
  if (!rawValue) {
    failures.push("No existe cron_last_run: el cron nunca se ha ejecutado en este entorno.");
    return { ok: false, ageHours: null, failures };
  }
  let hb;
  try {
    hb = typeof rawValue === "string" ? JSON.parse(rawValue) : rawValue;
  } catch {
    failures.push("cron_last_run contiene JSON inválido.");
    return { ok: false, ageHours: null, failures };
  }

  const ref = hb?.finishedAt ?? hb?.startedAt;
  const ageHours = typeof ref === "number" && ref > 0 ? (now - ref) / HOUR_MS : null;

  if (hb?.ok !== true) {
    failures.push(
      `La última corrida del cron terminó con error o quedó inconclusa (ok=${String(hb?.ok)}${hb?.error ? `, error=${hb.error}` : ""}).`,
    );
  }
  if (ageHours === null || !Number.isFinite(ageHours)) {
    failures.push("cron_last_run no tiene marca de tiempo válida (finishedAt/startedAt).");
  } else if (ageHours > maxAgeHours) {
    failures.push(
      `El cron no se ejecuta desde hace ${ageHours.toFixed(1)} h (máximo permitido: ${maxAgeHours} h).`,
    );
  }

  return { ok: failures.length === 0, ageHours, failures };
}

/**
 * Evalúa el reporte de `scripts/audit-prod.mjs` frente a los invariantes operativos.
 *
 * Márgenes de backlog: el cron corre cada 24 h; un pendiente >24 h puede esperar
 * hasta la siguiente corrida diaria (~48 h desde creación), así que `stale_pending`
 * alerta si el más antiguo supera `maxPendingAgeHours` (por defecto 50 h).
 */
export function evaluateAuditReport(
  report,
  { now = Date.now(), maxPendingAgeHours = 50, maxOrphans = 0 } = {},
) {
  const failures = [];

  for (const row of report?.stats_drift ?? []) {
    const drift = Number(row.drift_bytes ?? 0);
    const countDrift = Number(row.media_count ?? 0) - Number(row.actual_count ?? 0);
    if (drift !== 0 || countDrift !== 0) {
      failures.push(
        `Deriva de cuota en usuario ${String(row.user_id).slice(0, 8)}…: drift_bytes=${drift}, count=${row.media_count}/${row.actual_count}.`,
      );
    }
  }

  const dupSameUser = report?.dup_sha_same_user ?? [];
  if (dupSameUser.length > 0) {
    failures.push(`Duplicados sha256 dentro del mismo usuario: ${dupSameUser.length} caso(s).`);
  }

  const dateMismatch = Number(report?.date_group_mismatch?.[0]?.c ?? 0);
  if (dateMismatch > 0) {
    failures.push(`Filas con date_group inconsistente respecto a taken_at: ${dateMismatch}.`);
  }

  const pending = report?.pending_backlog?.[0];
  if (pending && Number(pending.stale_pending ?? 0) > 0 && pending.oldest_created) {
    const oldestAgeHours = (now - Number(pending.oldest_created)) / HOUR_MS;
    if (oldestAgeHours > maxPendingAgeHours) {
      failures.push(
        `Backlog pending sin purgar por el cron: ${pending.stale_pending} fila(s), más antigua de hace ${oldestAgeHours.toFixed(1)} h.`,
      );
    }
  }

  if (report?.cron_heartbeat !== undefined) {
    const hb = evaluateCronHeartbeat(report.cron_heartbeat, { now });
    failures.push(...hb.failures);
  }

  if (report?.r2 && !report.r2.skipped) {
    const orphanCount = report.r2.orphans?.length ?? 0;
    if (orphanCount > maxOrphans) {
      failures.push(
        `Objetos huérfanos en R2 por encima del umbral: ${orphanCount} > ${maxOrphans} (${report.r2.orphanBytes ?? 0} B).`,
      );
    }
  }

  return { ok: failures.length === 0, failures };
}

/**
 * Evalúa las métricas de invocación de Cloudflare Workers GraphQL (`workersInvocationsAdaptive`).
 *
 * Para evitar falsos positivos con tráfico nocturno muy bajo (p. ej. 1 error en 5 requests),
 * exige al menos `minRequests` peticiones para aplicar el porcentaje (`maxErrorRate`, 0.5 % por SLO),
 * pero dispara siempre si los errores absolutos alcanzan `minAbsoluteErrors` (por defecto 5).
 */
export function evaluateWorker5xxSlo(
  groups,
  { maxErrorRate = 0.005, minRequests = 20, minAbsoluteErrors = 5 } = {},
) {
  let requests = 0;
  let errors = 0;

  for (const g of groups ?? []) {
    requests += Number(g?.sum?.requests ?? 0);
    errors += Number(g?.sum?.errors ?? 0);
  }

  const errorRate = requests > 0 ? errors / requests : 0;
  const failures = [];

  if (errors >= minAbsoluteErrors) {
    failures.push(
      `Errores de ejecución en Worker (${errors} errores sobre ${requests} requests, ${(errorRate * 100).toFixed(2)} %) superan el tope absoluto (${minAbsoluteErrors}).`,
    );
  } else if (requests >= minRequests && errorRate > maxErrorRate) {
    failures.push(
      `Tasa de error 5xx del Worker (${(errorRate * 100).toFixed(2)} %, ${errors}/${requests}) supera el SLO de ${(maxErrorRate * 100).toFixed(2)} %.`,
    );
  }

  return {
    ok: failures.length === 0,
    requests,
    errors,
    errorRate,
    failures,
  };
}
