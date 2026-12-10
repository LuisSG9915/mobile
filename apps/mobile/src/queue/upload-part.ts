import { File, FileMode } from "expo-file-system";

/**
 * PUT de UNA parte multipart en nativo, sin base64.
 *
 * Antes cada parte de 5 MiB se leía con `readAsStringAsync(base64)` (×1.33 de
 * tamaño), se escribía a caché y se subía con `uploadAsync`: dos copias por byte,
 * ~1.4 GB de strings para un vídeo de 1 GB y cero progreso. Aquí se corta el
 * archivo con `File.slice()` (Blob perezoso), se pasa a `ArrayBuffer` una sola
 * vez y se sube con XHR, que sí reporta `upload.onprogress` por byte.
 *
 * Mismo contrato que `web/upload.ts#uploadPartBlob`: ETag obligatorio, 404 se
 * propaga con status para que el processor distinga "sesión muerta" de un fallo
 * de red.
 */

// withDeadline no se usa: los bytes van directamente a XHR.

/** Trozo de lectura: acota el pico de memoria al copiar cada parte. */
const READ_CHUNK_BYTES = 4 * 1024 * 1024;

const CANCELLED_MSG = "Subida cancelada.";
const STALLED_MSG = "La subida de la parte se estancó por falta de red.";
/** Sin progreso en este tiempo = subida estancada → abortar y reintentar. */
const STALL_MS = 90_000;
const WATCHDOG_TICK_MS = 15_000;

export class PartUploadError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "PartUploadError";
    this.status = status;
  }
}

/** Lee [start, end) del archivo como bytes. Sin Blob: en RN `File.slice()` crea un Blob desde ArrayBuffer y falla. */
export function readFileRange(uri: string, start: number, end: number): Uint8Array {
  const length = end - start;
  const handle = new File(uri).open(FileMode.ReadOnly);
  try {
    handle.offset = start;
    const out = new Uint8Array(length);
    let pos = 0;
    while (pos < length) {
      const chunk = handle.readBytes(Math.min(length - pos, READ_CHUNK_BYTES));
      if (!chunk.byteLength) break;
      out.set(chunk, pos);
      pos += chunk.byteLength;
    }
    if (pos !== length) throw new Error(`Lectura incompleta del archivo (${pos} de ${length} B).`);
    return out;
  } finally {
    handle.close();
  }
}

export type UploadPartInput = {
  url: string;
  /** Cuerpo de la parte: bytes del rango (nativo) o un Blob (web). */
  blob: Blob | Uint8Array;
  headers?: Record<string, string>;
  onProgress?: (sent: number, total: number) => void;
  signal?: AbortSignal;
};

export async function uploadPartBlob({
  url,
  blob,
  headers,
  onProgress,
  signal,
}: UploadPartInput): Promise<{ etag: string }> {
  if (signal?.aborted) throw new Error(CANCELLED_MSG);

  // En React Native, `Blob.arrayBuffer()` no está soportado y lanza
  // "Creating blobs from 'ArrayBuffer'...". Enviamos el Blob directamente a XHR,
  // que reporta progreso por byte igual que con ArrayBuffer.
  if (signal?.aborted) throw new Error(CANCELLED_MSG);

  return new Promise<{ etag: string }>((resolve, reject) => {
    const bodySize = blob instanceof Uint8Array ? blob.byteLength : blob.size;
    const xhr = new XMLHttpRequest();
    let settled = false;
    let lastProgressAt = Date.now();

    const cleanup = () => {
      clearInterval(watchdog);
      signal?.removeEventListener("abort", onAbortSignal);
    };
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const onAbortSignal = () => {
      try {
        xhr.abort();
      } catch {}
    };

    const watchdog = setInterval(() => {
      if (Date.now() - lastProgressAt > STALL_MS) {
        try {
          xhr.abort();
        } catch {}
      }
    }, WATCHDOG_TICK_MS);

    signal?.addEventListener("abort", onAbortSignal);

    xhr.open("PUT", url);
    // El prefirmado de UploadPart en R2 solo firma `host`; Android React Native
    // (NetworkingModule.kt) rechaza localmente cualquier payload Uint8Array/base64
    // sin Content-Type, por lo que garantizamos application/octet-stream por defecto.
    let hasContentType = false;
    for (const [key, value] of Object.entries(headers ?? {})) {
      const lower = key.toLowerCase();
      if (lower === "content-length") continue;
      if (lower === "content-type") hasContentType = true;
      xhr.setRequestHeader(key, value);
    }
    if (!hasContentType) {
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
    }

    xhr.upload.onprogress = (event: ProgressEvent) => {
      lastProgressAt = Date.now();
      onProgress?.(event.loaded, event.total || bodySize);
    };

    xhr.onload = () => {
      const etag = xhr.getResponseHeader("ETag");
      if (xhr.status === 200 || xhr.status === 204) {
        if (!etag) {
          // Sin ETag no se puede ensamblar: inventarlo produce un finalize
          // rechazado con parts_mismatch y el servidor borra la fila.
          finish(() =>
            reject(new PartUploadError(xhr.status, "R2 no devolvió ETag para la parte.")),
          );
          return;
        }
        finish(() => resolve({ etag }));
        return;
      }
      finish(() =>
        reject(
          new PartUploadError(xhr.status, `La subida de la parte falló (HTTP ${xhr.status}).`),
        ),
      );
    };
    xhr.onerror = () => {
      const detail = typeof xhr.responseText === "string" ? xhr.responseText.trim() : "";
      finish(() =>
        reject(
          new Error(
            detail
              ? `La subida de la parte falló por red (${detail}).`
              : "La subida de la parte falló por red.",
          ),
        ),
      );
    };
    xhr.ontimeout = () => finish(() => reject(new Error(STALLED_MSG)));
    xhr.onabort = () =>
      finish(() => reject(new Error(signal?.aborted ? CANCELLED_MSG : STALLED_MSG)));

    xhr.send(blob);
  });
}
