import { toWallClockUtc } from "../lib/wall-clock";
import { albumRelativePath } from "./plan";

export type VerifyStatus = "ok" | "warn" | "fail";

export interface VerifyExpected {
  sha256: string;
  takenAt: number;
  albumTitle: string | null;
  isFavorite: boolean;
  caption: string | null;
}

export interface VerifyActual {
  dateTaken: number | null;
  relativePath: string | null;
  isFavorite: boolean | null;
  description: string | null;
}

export interface VerifyItemResult {
  status: VerifyStatus;
  problems: string[];
}

const DATE_TOLERANCE_MS = 2000;
const HALF_HOUR_MS = 30 * 60 * 1000;

function normalizeRelativePath(path: string | null): string | null {
  if (!path) return null;
  return path.endsWith("/") ? path : `${path}/`;
}

function isHalfHourMultiple(diffMs: number): boolean {
  if (diffMs < HALF_HOUR_MS - DATE_TOLERANCE_MS) return false;
  const nearest = Math.round(diffMs / HALF_HOUR_MS) * HALF_HOUR_MS;
  return Math.abs(diffMs - nearest) <= DATE_TOLERANCE_MS;
}

/**
 * Compara lo esperado en el manifiesto con lo leído realmente de MediaStore y el SHA-256
 * calculado sobre los bytes restaurados.
 */
export function verifyRestoredItem(
  expected: VerifyExpected,
  actual: VerifyActual | null,
  actualSha: string | null,
): VerifyItemResult {
  if (!actual) {
    return {
      status: "fail",
      problems: ["No se encontró el archivo en la galería"],
    };
  }

  let hasFail = false;
  let hasWarn = false;
  const problems: string[] = [];

  if (!actualSha || actualSha.toLowerCase() !== expected.sha256.toLowerCase()) {
    hasFail = true;
    problems.push("SHA-256 distinto al original");
  }

  if (actual.dateTaken == null) {
    hasFail = true;
    problems.push("Fecha de captura ausente en MediaStore");
  } else {
    const diff = Math.abs(toWallClockUtc(actual.dateTaken) - expected.takenAt);
    if (diff > DATE_TOLERANCE_MS) {
      hasFail = true;
      if (isHalfHourMultiple(diff)) {
        problems.push(`Fecha con desfase de zona horaria (${Math.round(diff / 60_000)} min)`);
      } else {
        problems.push(`Fecha de captura distinta (${Math.round(diff / 1000)} s)`);
      }
    }
  }

  const expectedPath = albumRelativePath(expected.albumTitle);
  const actualPath = normalizeRelativePath(actual.relativePath);
  if (actualPath !== expectedPath) {
    hasFail = true;
    problems.push(`Carpeta distinta: esperada ${expectedPath}, actual ${actualPath ?? "(vacía)"}`);
  }

  if (actual.isFavorite !== null && actual.isFavorite !== expected.isFavorite) {
    hasFail = true;
    problems.push("Estado de favorito distinto");
  }

  const expectedDesc = (expected.caption ?? "").trim();
  const actualDesc = (actual.description ?? "").trim();
  if (actualDesc !== expectedDesc) {
    hasWarn = true;
    problems.push("Descripción distinta en MediaStore");
  }

  const status: VerifyStatus = hasFail ? "fail" : hasWarn ? "warn" : "ok";
  return { status, problems };
}
