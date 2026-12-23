import { Directory, File, Paths } from "expo-file-system";
import type { ThumbResult } from "./thumb";

/**
 * Miniatura y vista previa de un archivo grande, guardadas mientras dura su subida por partes.
 *
 * Una subida larga abarca varias ventanas en segundo plano. Regenerarlas en cada una gasta minutos
 * de CPU y, si la compresión da otro tamaño, el servidor rechaza la reanudación.
 */
export type UploadArtifacts = {
  thumb: ThumbResult;
  preview: { uri: string; bytes: number } | null;
};

const ROOT = "upload-artifacts";
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

const dirFor = (sha256: string) => new Directory(Paths.document, ROOT, sha256);

export function loadArtifacts(sha256: string): UploadArtifacts | null {
  try {
    const dir = dirFor(sha256);
    const meta = new File(dir, "meta.json");
    if (!meta.exists) return null;
    const { thumbhash, hasPreview } = JSON.parse(meta.textSync()) as {
      thumbhash: string;
      hasPreview: boolean;
    };
    const thumb = new File(dir, "thumb.webp");
    const preview = new File(dir, "preview.mp4");
    if (!thumb.exists || (hasPreview && !preview.exists)) return null;
    return {
      thumb: { uri: thumb.uri, bytes: thumb.size ?? 0, thumbhash },
      preview: hasPreview ? { uri: preview.uri, bytes: preview.size ?? 0 } : null,
    };
  } catch {
    return null;
  }
}

/** Mueve los archivos fuera de la caché. Si falla, devuelve los originales: la subida sigue. */
export function saveArtifacts(sha256: string, artifacts: UploadArtifacts): UploadArtifacts {
  try {
    const dir = dirFor(sha256);
    if (dir.exists) dir.delete();
    dir.create({ intermediates: true });
    new File(artifacts.thumb.uri).copy(new File(dir, "thumb.webp"));
    if (artifacts.preview) new File(artifacts.preview.uri).copy(new File(dir, "preview.mp4"));
    // El meta va al final: su presencia indica que lo demás está completo.
    const meta = new File(dir, "meta.json");
    meta.create();
    meta.write(
      JSON.stringify({
        thumbhash: artifacts.thumb.thumbhash,
        hasPreview: Boolean(artifacts.preview),
      }),
    );
    return loadArtifacts(sha256) ?? artifacts;
  } catch {
    removeArtifacts(sha256);
    return artifacts;
  }
}

export function removeArtifacts(sha256: string): void {
  try {
    const dir = dirFor(sha256);
    if (dir.exists) dir.delete();
  } catch {}
}

/** Limpia restos de subidas abandonadas (archivo borrado, cuenta cerrada…). */
export function purgeStaleArtifacts(now = Date.now()): void {
  try {
    const root = new Directory(Paths.document, ROOT);
    if (!root.exists) return;
    for (const entry of root.list()) {
      const meta = entry instanceof Directory ? new File(entry, "meta.json") : null;
      const modified = meta?.exists ? (meta.modificationTime ?? 0) : 0;
      if (now - modified > MAX_AGE_MS) entry.delete();
    }
  } catch {}
}
