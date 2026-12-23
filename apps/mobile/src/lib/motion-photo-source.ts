import { Directory, File, FileMode, Paths } from "expo-file-system";
import {
  detectMotionPhoto,
  findMp4Start,
  MOTION_HEAD_BYTES,
  MOTION_TAIL_BYTES,
} from "./motion-photo";

/** Tope del video incrustado: evita cargar en memoria archivos con longitudes corruptas. */
const MAX_VIDEO_BYTES = 40 * 1024 * 1024;

type RangeReader = {
  size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
};

function localReader(uri: string): RangeReader {
  const file = new File(uri);
  return {
    size: file.size ?? 0,
    read: async (offset, length) => {
      const handle = file.open(FileMode.ReadOnly);
      try {
        handle.offset = offset;
        return handle.readBytes(length);
      } finally {
        handle.close();
      }
    },
  };
}

async function remoteReader(url: string): Promise<{ reader: RangeReader; head: Uint8Array }> {
  const get = async (range: string) => {
    const res = await fetch(url, { headers: { Range: `bytes=${range}` } });
    // Un 200 traería el original completo: solo se acepta contenido parcial.
    if (res.status !== 206) throw new Error(`range_${res.status}`);
    return res;
  };
  const first = await get(`0-${MOTION_HEAD_BYTES - 1}`);
  const size = Number(/\/(\d+)$/.exec(first.headers.get("content-range") ?? "")?.[1] ?? 0);
  return {
    head: new Uint8Array(await first.arrayBuffer()),
    reader: {
      size,
      read: async (offset, length) =>
        new Uint8Array(await (await get(`${offset}-${offset + length - 1}`)).arrayBuffer()),
    },
  };
}

/**
 * Extrae el video de una foto en movimiento a la caché y devuelve su URI; null si es una foto
 * normal. Usa la copia del teléfono si existe y, si no, solo los rangos necesarios del original.
 */
export async function loadMotionVideo(input: {
  key: string;
  localUri: string | null;
  remoteUrl: string | null;
}): Promise<string | null> {
  const dir = new Directory(Paths.cache, "motion");
  const cached = new File(dir, `${input.key.replace(/[^\w-]/g, "_")}.mp4`);
  if (cached.exists) return cached.uri;

  let reader: RangeReader;
  let head: Uint8Array;
  if (input.localUri) {
    reader = localReader(input.localUri);
    head = await reader.read(0, Math.min(MOTION_HEAD_BYTES, reader.size));
  } else if (input.remoteUrl) {
    ({ reader, head } = await remoteReader(input.remoteUrl));
  } else {
    return null;
  }
  if (reader.size <= MOTION_TAIL_BYTES || head[0] !== 0xff || head[1] !== 0xd8) return null;

  const tail = await reader.read(reader.size - MOTION_TAIL_BYTES, MOTION_TAIL_BYTES);
  const hint = detectMotionPhoto(head, tail);
  if (!hint) return null;

  const wanted = hint.kind === "length" ? hint.length : reader.size;
  const length = Math.min(wanted, reader.size, MAX_VIDEO_BYTES);
  const bytes = await reader.read(reader.size - length, length);
  const start = findMp4Start(bytes);
  if (start < 0) return null;

  if (!dir.exists) dir.create({ intermediates: true });
  cached.create({ overwrite: true });
  cached.write(bytes.subarray(start));
  return cached.uri;
}
