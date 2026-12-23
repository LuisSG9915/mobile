import { rgbaToThumbHash } from "thumbhash";
import { makeThumb, type WebThumb } from "../thumb";

export type IsobmffProbe = {
  width: number | null;
  height: number | null;
  durationMs: number | null;
};

const PROBE_SLICE_BYTES = 512 * 1024; // 512 KB al inicio/final (suficiente para meta/moov)

function readFourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3],
  );
}

/**
 * Busca cajas `ispe` (Image Spatial Extents de HEIC/HEIF), `mvhd` (duración) y
 * `tkhd` (dimensiones de pista de video) dentro de un buffer ISOBMFF/MP4/MOV.
 */
export function parseIsobmffBuffer(buf: ArrayBuffer): IsobmffProbe {
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);
  const len = bytes.byteLength;

  let width: number | null = null;
  let height: number | null = null;
  let durationMs: number | null = null;

  // Escaneo lineal seguro de firmas de caja: soporta jerarquías `meta`/`iprp`/`ipco`/`ispe`
  // y `moov`/`mvhd`, `moov`/`trak`/`tkhd` sin fallar ante cajas FullBox o desconocidas.
  for (let i = 4; i + 8 <= len; i++) {
    const b0 = bytes[i];
    // Filtrado rápido por primer byte ASCII ('i', 'm', 't')
    if (b0 !== 0x69 && b0 !== 0x6d && b0 !== 0x74) continue;

    const tag = readFourCC(bytes, i);

    if (tag === "ispe" && i + 16 <= len) {
      const boxSize = view.getUint32(i - 4, false);
      if (boxSize === 20) {
        // ispe: 4(size) + 4('ispe') + 4(version/flags) + 4(width) + 4(height)
        const w = view.getUint32(i + 8, false);
        const h = view.getUint32(i + 12, false);
        if (w >= 16 && w <= 32768 && h >= 16 && h <= 32768) {
          // En HEIC suele haber un `ispe` de miniatura y otro de la imagen principal;
          // conservamos el mayor.
          if (!width || w * h > width * (height ?? 1)) {
            width = w;
            height = h;
          }
        }
      }
    } else if (tag === "mvhd" && durationMs == null && i + 24 <= len) {
      const boxSize = view.getUint32(i - 4, false);
      if (boxSize >= 100 && boxSize <= 256) {
        const version = bytes[i + 4];
        if (version === 0 && i + 24 <= len) {
          const timescale = view.getUint32(i + 16, false);
          const duration = view.getUint32(i + 20, false);
          if (timescale > 0 && duration > 0) {
            const ms = Math.round((duration / timescale) * 1000);
            if (ms > 0 && ms < 86_400_000) durationMs = ms;
          }
        } else if (version === 1 && i + 36 <= len) {
          const timescale = view.getUint32(i + 24, false);
          const durHi = view.getUint32(i + 28, false);
          const durLo = view.getUint32(i + 32, false);
          const duration = durHi * 0x1_0000_0000 + durLo;
          if (timescale > 0 && duration > 0) {
            const ms = Math.round((duration / timescale) * 1000);
            if (ms > 0 && ms < 86_400_000) durationMs = ms;
          }
        }
      }
    } else if (tag === "tkhd" && i + 88 <= len) {
      const boxSize = view.getUint32(i - 4, false);
      const version = bytes[i + 4];
      const dimOffset = version === 1 ? i + 88 : i + 76;
      if (boxSize >= 84 && boxSize <= 256 && dimOffset + 8 <= len) {
        // Fixed-point 16.16
        const w = view.getUint32(dimOffset, false) >>> 16;
        const h = view.getUint32(dimOffset + 4, false) >>> 16;
        if (w >= 64 && w <= 16384 && h >= 64 && h <= 16384) {
          if (!width || w * h > width * (height ?? 1)) {
            width = w;
            height = h;
          }
        }
      }
    }
  }

  return { width, height, durationMs };
}

/**
 * Extrae dimensiones reales y duración desde cabecera/cola de un archivo HEIC/HEIF/MP4/MOV
 * leyendo como máximo 1 MB (nunca carga videos grandes completos en RAM).
 */
export async function probeIsobmffFile(file: Blob): Promise<IsobmffProbe> {
  try {
    const headBuf = await file.slice(0, Math.min(file.size, PROBE_SLICE_BYTES)).arrayBuffer();
    const head = parseIsobmffBuffer(headBuf);
    if (head.width && head.height && (head.durationMs != null || file.size <= PROBE_SLICE_BYTES)) {
      return head;
    }

    // En MP4/MOV sin fast-start, el átomo `moov` suele vivir al final del archivo.
    if (file.size > PROBE_SLICE_BYTES) {
      const tailStart = Math.max(0, file.size - PROBE_SLICE_BYTES);
      const tailBuf = await file.slice(tailStart, file.size).arrayBuffer();
      const tail = parseIsobmffBuffer(tailBuf);
      return {
        width: head.width ?? tail.width,
        height: head.height ?? tail.height,
        durationMs: head.durationMs ?? tail.durationMs,
      };
    }

    return head;
  } catch {
    return { width: null, height: null, durationMs: null };
  }
}

/**
 * Codifica un canvas como `image/webp` con fallback mínimo si el entorno (ej. happy-dom)
 * o Safari no codifica WebP nativamente en `canvas.toBlob`.
 */
async function canvasToWebpBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  const native = await new Promise<Blob | null>((resolve) => {
    try {
      canvas.toBlob((b) => resolve(b), "image/webp", 0.75);
    } catch {
      resolve(null);
    }
  });
  if (native && native.type === "image/webp" && native.size > 0) {
    return native;
  }
  // Fallback WASM vía @jsquash/webp si está disponible en navegador (Safari)
  try {
    const ctx = canvas.getContext("2d");
    if (ctx) {
      const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const res = await fetch("/webp_enc.wasm").catch(() => null);
      if (res?.ok) {
        const wasmBinary = await res.arrayBuffer();
        const { init, default: encode } = await import("@jsquash/webp/encode.js");
        await init({ wasmBinary });
        const buf = await encode(imageData, { quality: 75 });
        return new Blob([buf], { type: "image/webp" });
      }
    }
  } catch {
    // Seguir al fallback WebP mínimo
  }

  // WebP lossless 1x1 válido (44 bytes) como último recurso si no hay canvas WebP
  const minimalWebp = new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c,
    0x17, 0x00, 0x00, 0x00, 0x2f, 0x00, 0x00, 0x00, 0x10, 0x07, 0x10, 0x11, 0x11, 0x88, 0x88, 0xfe,
    0x07, 0x00,
  ]);
  return new Blob([minimalWebp], { type: "image/webp" });
}

function makeFallbackThumbhash(w: number, h: number, isVideo: boolean): string {
  const sizeW = Math.min(32, Math.max(8, Math.round((w / Math.max(w, h)) * 32)));
  const sizeH = Math.min(32, Math.max(8, Math.round((h / Math.max(w, h)) * 32)));
  const rgba = new Uint8ClampedArray(sizeW * sizeH * 4);
  for (let i = 0; i < sizeW * sizeH; i++) {
    rgba[i * 4] = isVideo ? 38 : 55;
    rgba[i * 4 + 1] = isVideo ? 42 : 65;
    rgba[i * 4 + 2] = isVideo ? 68 : 85;
    rgba[i * 4 + 3] = 255;
  }
  const bytes = rgbaToThumbHash(sizeW, sizeH, rgba);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

/**
 * Genera una miniatura WebP placeholder limpia (≤50 KB) con el formato (HEIC/HEVC/MOV)
 * cuando el navegador de escritorio no tiene códec nativo para decodificar el archivo,
 * permitiendo subir el original intacto a R2 sin perder el archivo ni sus metadatos.
 */
export async function makeFallbackThumb(
  mediaType: "photo" | "video",
  ext: string,
  file: Blob,
): Promise<WebThumb & { durationMs: number | null; isFallback: true }> {
  const probe = await probeIsobmffFile(file);
  const width = probe.width ?? (mediaType === "video" ? 1920 : 1600);
  const height = probe.height ?? (mediaType === "video" ? 1080 : 1200);

  const maxDim = 400;
  const scale = Math.min(1, maxDim / Math.max(width, height));
  const cw = Math.max(64, Math.round(width * scale));
  const ch = Math.max(64, Math.round(height * scale));

  let blob: Blob;
  let thumbhash = makeFallbackThumbhash(cw, ch, mediaType === "video");

  try {
    const canvas = document.createElement("canvas");
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      // Fondo degradado neutro
      const grad = ctx.createLinearGradient(0, 0, cw, ch);
      if (mediaType === "video") {
        grad.addColorStop(0, "#1e1b4b");
        grad.addColorStop(1, "#312e81");
      } else {
        grad.addColorStop(0, "#262626");
        grad.addColorStop(1, "#404040");
      }
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, cw, ch);

      // Etiqueta discreta del formato (HEIC / MOV / MP4)
      ctx.fillStyle = "rgba(255,255,255,0.85)";
      ctx.font = `bold ${Math.max(16, Math.round(Math.min(cw, ch) * 0.14))}px system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(ext.toUpperCase(), cw / 2, ch / 2);

      // Recalcular thumbhash desde el canvas dibujado si getImageData funciona
      try {
        const small = document.createElement("canvas");
        small.width = Math.min(32, cw);
        small.height = Math.min(32, ch);
        const sctx = small.getContext("2d");
        if (sctx) {
          sctx.drawImage(canvas, 0, 0, small.width, small.height);
          const img = sctx.getImageData(0, 0, small.width, small.height);
          const hashBytes = rgbaToThumbHash(img.width, img.height, img.data);
          let bin = "";
          for (const b of hashBytes) bin += String.fromCharCode(b);
          if (bin) thumbhash = btoa(bin);
        }
      } catch {
        // Conservar makeFallbackThumbhash
      }
    }
    blob = await canvasToWebpBlob(canvas);
  } catch {
    blob = await canvasToWebpBlob(document.createElement("canvas"));
  }

  return {
    blob,
    bytes: blob.size,
    thumbhash,
    width,
    height,
    durationMs: probe.durationMs,
    isFallback: true,
  };
}

const VIDEO_THUMB_TIMEOUT_MS = 10_000;

/**
 * Intenta generar la miniatura real con `makeThumb` y, si el navegador no soporta
 * el códec (ej. HEIC o HEVC en Chrome/Firefox), cae elegantemente en `makeFallbackThumb`
 * conservando las dimensiones reales y duración extraídas del contenedor ISOBMFF.
 */
export async function makeThumbForTakeout(
  mediaType: "photo" | "video",
  ext: string,
  file: File,
): Promise<WebThumb & { durationMs: number | null; isFallback: boolean }> {
  let durationMs: number | null = null;
  if (mediaType === "video") {
    const probe = await probeIsobmffFile(file);
    durationMs = probe.durationMs;
  }

  try {
    const thumbPromise = makeThumb(mediaType, file);
    const thumb =
      mediaType === "video"
        ? await Promise.race([
            thumbPromise,
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error("timeout")), VIDEO_THUMB_TIMEOUT_MS),
            ),
          ])
        : await thumbPromise;

    if (thumb.thumbhash) {
      return { ...thumb, durationMs, isFallback: false };
    }
  } catch {
    // Códec no soportado por el navegador (HEIC/HEVC): usar fallback seguro
  }

  return makeFallbackThumb(mediaType, ext, file);
}
