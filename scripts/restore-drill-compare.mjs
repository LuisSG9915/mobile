import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const DATE_TOLERANCE_MS = 2000;
const HALF_HOUR_MS = 30 * 60 * 1000;

/**
 * Sanea el título de un álbum para usarlo como nombre de carpeta en Android.
 * Mantener en sync con `sanitizeAlbumFolder` en `apps/mobile/src/restore/plan.ts`.
 */
export function sanitizeAlbumFolder(title) {
  const cleaned = String(title)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: eliminar caracteres de control en nombres de carpeta
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+|[.\s]+$/g, "")
    .slice(0, 80)
    .replace(/[.\s]+$/g, "");
  return cleaned || "Álbum";
}

function normalizeRelativePath(path) {
  if (!path) return null;
  return path.endsWith("/") ? path : `${path}/`;
}

function isHalfHourMultiple(diffMs) {
  if (diffMs < HALF_HOUR_MS - DATE_TOLERANCE_MS) return false;
  const nearest = Math.round(diffMs / HALF_HOUR_MS) * HALF_HOUR_MS;
  return Math.abs(diffMs - nearest) <= DATE_TOLERANCE_MS;
}

/**
 * Compara la lista esperada generada desde Takeout contra el informe JSON
 * producido por "Verificar restauración" en el teléfono.
 */
export function compareDrill(expectedList, report) {
  const bySha = new Map();
  for (const item of report?.items ?? []) {
    const key = item?.expected?.sha256?.toLowerCase();
    if (key) bySha.set(key, item);
  }

  const results = [];
  let ok = 0;
  let warn = 0;
  let fail = 0;

  for (const exp of expectedList) {
    const sha = exp.sha256.toLowerCase();
    const row = bySha.get(sha);
    const actual = row?.actual ?? null;

    if (!row || !actual) {
      fail++;
      results.push({
        sha256: sha,
        name: exp.name,
        status: "fail",
        problems: ["Falta en el teléfono (no aparece en el informe de restauración)"],
      });
      continue;
    }

    let hasFail = false;
    let hasWarn = false;
    const problems = [];

    if (!actual.sha256 || actual.sha256.toLowerCase() !== sha) {
      hasFail = true;
      problems.push("SHA-256 distinto al original de Takeout");
    }

    if (exp.photoTakenTimeMs != null) {
      if (actual.dateTaken == null) {
        hasFail = true;
        problems.push("Fecha de captura ausente en MediaStore");
      } else {
        const diff = Math.abs(actual.dateTaken - exp.photoTakenTimeMs);
        if (diff > DATE_TOLERANCE_MS) {
          hasFail = true;
          if (isHalfHourMultiple(diff)) {
            problems.push(`Fecha con desfase horario (${Math.round(diff / 60_000)} min)`);
          } else {
            problems.push(`Fecha de captura distinta (${Math.round(diff / 1000)} s)`);
          }
        }
      }
    }

    const actualPath = normalizeRelativePath(actual.relativePath);
    const albums = Array.isArray(exp.albums) ? exp.albums : [];
    const allowedPaths =
      albums.length > 0
        ? albums.map((title) => `Pictures/${sanitizeAlbumFolder(title)}/`)
        : ["DCIM/Restaurado/"];

    if (!actualPath || !allowedPaths.includes(actualPath)) {
      hasFail = true;
      problems.push(
        `Álbum/carpeta distinta: esperada ${allowedPaths.join(" o ")}, actual ${actualPath ?? "(vacía)"}`,
      );
    }

    if (actual.isFavorite !== null && actual.isFavorite !== Boolean(exp.favorite)) {
      hasFail = true;
      problems.push("Estado de favorito distinto");
    }

    const expDesc = (exp.description ?? "").trim();
    const actDesc = (actual.description ?? "").trim();
    if (actDesc !== expDesc) {
      hasWarn = true;
      problems.push("Descripción distinta en MediaStore");
    }

    const status = hasFail ? "fail" : hasWarn ? "warn" : "ok";
    if (status === "ok") ok++;
    else if (status === "warn") warn++;
    else fail++;

    results.push({ sha256: sha, name: exp.name, status, problems });
  }

  return { total: expectedList.length, ok, warn, fail, results };
}

function main() {
  const [expectedPath, reportPath] = process.argv.slice(2);
  if (!expectedPath || !reportPath) {
    console.error("Uso: node scripts/restore-drill-compare.mjs <expected.json> <report.json>");
    process.exit(2);
  }

  const expectedList = JSON.parse(readFileSync(expectedPath, "utf8"));
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  const summary = compareDrill(expectedList, report);

  console.log(
    `Ensayo de restauración: ${summary.total} esperados · ${summary.ok} ok · ${summary.warn} avisos · ${summary.fail} fallos`,
  );

  for (const r of summary.results) {
    if (r.status === "ok") continue;
    const tag = r.status === "fail" ? "FAIL" : "WARN";
    console.log(`  [${tag}] ${r.name} (${r.sha256.slice(0, 12)}): ${r.problems.join(" · ")}`);
  }

  if (summary.fail > 0) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
