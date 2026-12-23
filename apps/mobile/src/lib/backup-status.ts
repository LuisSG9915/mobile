import type { MediaAccess } from "./media-access";

export type BackupStatus =
  | "paused"
  | "no_access"
  | "no_albums"
  | "uploading"
  | "waiting_wifi"
  | "queued"
  | "failed"
  | "limited_access"
  | "up_to_date";

/** Estado de Respaldo. «Al día» exige acceso completo, nada pendiente y ningún error. */
export function resolveBackupStatus(input: {
  paused: boolean;
  access: MediaAccess;
  noAlbumsSelected: boolean;
  running: boolean;
  wifiOnly: boolean;
  pending: number;
  failed: number;
}): BackupStatus {
  if (input.paused) return "paused";
  if (input.access === "none") return "no_access";
  if (input.noAlbumsSelected) return "no_albums";
  if (input.pending > 0) {
    if (input.running) return "uploading";
    return input.wifiOnly ? "waiting_wifi" : "queued";
  }
  if (input.failed > 0) return "failed";
  return input.access === "limited" ? "limited_access" : "up_to_date";
}

/** Porcentaje entero que solo llega a 100 cuando de verdad está todo (955/957 es 99). */
export function wholePercent(fraction: number): number {
  const pct = Math.max(0, Math.min(1, fraction)) * 100;
  // El épsilon evita que 0,29 × 100 = 28,999… baje un punto de más.
  return Math.floor(pct + 1e-9);
}

const HUAWEI_RE = /huawei|honor/i;

/** Huawei y Honor cierran apps aunque tengan un servicio en primer plano: requieren pasos propios. */
export function isHuaweiFamily(manufacturer: string | null | undefined): boolean {
  return HUAWEI_RE.test(manufacturer ?? "");
}
