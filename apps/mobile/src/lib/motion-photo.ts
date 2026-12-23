/**
 * Fotos en movimiento: un JPEG con un MP4 pegado al final. Google y Samsung lo declaran en el XMP;
 * Huawei/Honor solo dejan una marca al final del archivo.
 */

/** El XMP de Google va en los primeros segmentos del JPEG. */
export const MOTION_HEAD_BYTES = 128 * 1024;
export const MOTION_TAIL_BYTES = 64;

export type MotionHint =
  /** Los últimos `length` bytes del archivo empiezan en el video. */
  | { kind: "length"; length: number }
  /** Hay video, pero hay que buscar dónde empieza. */
  | { kind: "scan" };

function ascii(bytes: Uint8Array): string {
  let out = "";
  const CHUNK = 8192;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    out += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return out;
}

/** Decide si es una foto en movimiento con el principio y el final del archivo. */
export function detectMotionPhoto(head: Uint8Array, tail: Uint8Array): MotionHint | null {
  // Solo JPEG: en HEIC el contenedor ya usa cajas `ftyp` y el recorte no serviría.
  if (head[0] !== 0xff || head[1] !== 0xd8) return null;
  const xmp = ascii(head);

  const micro = /MicroVideoOffset(?:="|>)(\d+)/.exec(xmp);
  if (micro && Number(micro[1]) > 0) return { kind: "length", length: Number(micro[1]) };

  if (/MotionPhoto(?:="|>)1/.test(xmp)) {
    // El contenedor lista las partes; la de semántica MotionPhoto lleva la longitud del MP4.
    for (const item of xmp.match(/<Container:Item\b[^>]*>/g) ?? []) {
      if (!/Item:Semantic="MotionPhoto"/.test(item)) continue;
      const length = Number(/Item:Length="(\d+)"/.exec(item)?.[1] ?? 0);
      const padding = Number(/Item:Padding="(\d+)"/.exec(item)?.[1] ?? 0);
      if (length > 0) return { kind: "length", length: length + padding };
    }
    return { kind: "scan" };
  }

  const end = ascii(tail);
  // Huawei/Honor terminan en «LIVE_<n>»; Samsung cierra su bloque de datos con «SEFT».
  if (/LIVE_\d+/.test(end) || end.endsWith("SEFT")) return { kind: "scan" };
  return null;
}

/** Inicio del MP4 dentro de `bytes`: la caja `ftyp` precedida de su tamaño. -1 si no hay. */
export function findMp4Start(bytes: Uint8Array): number {
  for (let i = 4; i + 8 <= bytes.length; i++) {
    if (
      bytes[i] === 0x66 &&
      bytes[i + 1] === 0x74 &&
      bytes[i + 2] === 0x79 &&
      bytes[i + 3] === 0x70
    ) {
      const size =
        bytes[i - 4] * 0x1000000 + bytes[i - 3] * 0x10000 + bytes[i - 2] * 0x100 + bytes[i - 1];
      // Una caja ftyp real es corta; así se descartan coincidencias dentro de la imagen.
      if (size >= 12 && size <= 256) return i - 4;
    }
  }
  return -1;
}
