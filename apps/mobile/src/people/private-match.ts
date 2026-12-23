import type { TimelineItem } from "@photos/shared";

export type LocalCandidate = {
  assetId: string;
  takenAt: number;
  width: number;
  height: number;
  remoteId: string | null;
  sha256: string | null;
};

/**
 * Archivos del teléfono que son (o podrían ser) la copia de algo privado, también lo que se hizo
 * privado desde la web u otro móvil. Ante la duda se excluye: mejor una foto menos en Personas que
 * una privada de más.
 */
export function matchPrivateAssets(
  locals: LocalCandidate[],
  remote: Pick<TimelineItem, "id" | "sha256" | "takenAt" | "width" | "height">[],
): string[] {
  const ids = new Set(remote.map((r) => r.id));
  const hashes = new Set(remote.map((r) => r.sha256));
  // Las dimensiones pueden venir giradas según quién leyera el EXIF.
  const shape = (takenAt: number, w: number, h: number) =>
    `${Math.floor(takenAt / 1000)}:${Math.min(w, h)}x${Math.max(w, h)}`;
  const shapes = new Set(remote.map((r) => shape(r.takenAt, r.width, r.height)));
  return locals
    .filter((l) => {
      if (l.remoteId) return ids.has(l.remoteId);
      if (l.sha256) return hashes.has(l.sha256);
      return shapes.has(shape(l.takenAt, l.width, l.height));
    })
    .map((l) => l.assetId);
}
