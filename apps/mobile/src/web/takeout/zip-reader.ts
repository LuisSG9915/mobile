/**
 * Lector ZIP/ZIP64 ligero y perezoso para archivos Google Takeout grandes (multi-GB).
 *
 * Lee únicamente el Central Directory al final del `File` mediante `file.slice()`
 * sin cargar el archivo completo en RAM. Cada entrada extrae sus bytes bajo
 * demanda:
 * - Método 0 (STORE): devuelve un `File` respaldado por `file.slice()` sin copia en memoria.
 * - Método 8 (DEFLATE): descomprime vía `DecompressionStream("deflate-raw")`.
 */

const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD_LOCATOR = 0x07064b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_CENTRAL_DIR = 0x02014b50;
const SIG_LOCAL_HEADER = 0x04034b50;

const MAX_EOCD_SEARCH = 65_557; // 22 bytes EOCD + max 65535 bytes comment

export type ZipEntry = {
  /** Ruta normalizada dentro del ZIP con separadores `/` y sin `/` inicial. */
  path: string;
  /** Nombre del archivo (último segmento de la ruta). */
  name: string;
  /** Tamaño descomprimido en bytes. */
  size: number;
  /** Fecha de modificación en epoch ms. */
  lastModified: number;
  /** Método de compresión: 0 = STORE, 8 = DEFLATE. */
  compressionMethod: number;
  /** Extrae el contenido como `File` (o `Blob`) bajo demanda. */
  getFile: () => Promise<File>;
  /** Lee el contenido como texto UTF-8 (útil para los `.json` laterales). */
  getText: () => Promise<string>;
};

function readUint64LE(view: DataView, offset: number): number {
  const lo = view.getUint32(offset, true);
  const hi = view.getUint32(offset + 4, true);
  return hi * 0x1_0000_0000 + lo;
}

function dosDateTimeToMs(dosTime: number, dosDate: number): number {
  if (dosDate === 0 && dosTime === 0) return Date.now();
  const year = ((dosDate >> 9) & 0x7f) + 1980;
  const month = ((dosDate >> 5) & 0x0f) - 1;
  const day = dosDate & 0x1f;
  const hours = (dosTime >> 11) & 0x1f;
  const minutes = (dosTime >> 5) & 0x3f;
  const seconds = (dosTime & 0x1f) * 2;
  const ms = Date.UTC(year, Math.max(0, month), Math.max(1, day), hours, minutes, seconds);
  return Number.isFinite(ms) ? ms : Date.now();
}

function normalizeZipPath(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+/g, "/");
}

async function decompressRawDeflate(compressed: Blob): Promise<ArrayBuffer> {
  if (typeof DecompressionStream === "undefined") {
    throw new Error(
      "Este navegador no soporta la descompresión de archivos ZIP (DecompressionStream).",
    );
  }
  const stream = compressed.stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Response(stream).arrayBuffer();
}

/**
 * Parsea el Central Directory de un archivo `.zip` (estándar o ZIP64) y devuelve
 * las entradas de archivos (omitiendo directorios y metadatos `__MACOSX`).
 */
export async function readZipEntries(zipFile: Blob): Promise<ZipEntry[]> {
  if (zipFile.size < 22) {
    throw new Error("El archivo ZIP está vacío o dañado.");
  }

  // 1. Localizar End of Central Directory (EOCD) desde el final del archivo.
  const tailSize = Math.min(zipFile.size, MAX_EOCD_SEARCH);
  const tailStart = zipFile.size - tailSize;
  const tailBuf = await zipFile.slice(tailStart, zipFile.size).arrayBuffer();
  const tailView = new DataView(tailBuf);

  let eocdOffset = -1;
  for (let i = tailBuf.byteLength - 22; i >= 0; i--) {
    if (tailView.getUint32(i, true) === SIG_EOCD) {
      const commentLen = tailView.getUint16(i + 20, true);
      if (i + 22 + commentLen === tailBuf.byteLength) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset === -1) {
    throw new Error("No se encontró la cabecera central del archivo ZIP.");
  }

  let totalEntries = tailView.getUint16(eocdOffset + 10, true);
  let cdSize = tailView.getUint32(eocdOffset + 12, true);
  let cdOffset = tailView.getUint32(eocdOffset + 16, true);

  // 2. Comprobar ZIP64 EOCD Locator (20 bytes antes del EOCD) para ZIPs > 4 GB o > 65535 entradas.
  const eocdAbsOffset = tailStart + eocdOffset;
  if (
    (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) &&
    eocdAbsOffset >= 20
  ) {
    const locBuf = await zipFile.slice(eocdAbsOffset - 20, eocdAbsOffset).arrayBuffer();
    const locView = new DataView(locBuf);
    if (locView.getUint32(0, true) === SIG_ZIP64_EOCD_LOCATOR) {
      const zip64EocdOffset = readUint64LE(locView, 8);
      const z64Buf = await zipFile.slice(zip64EocdOffset, zip64EocdOffset + 56).arrayBuffer();
      const z64View = new DataView(z64Buf);
      if (z64View.getUint32(0, true) === SIG_ZIP64_EOCD) {
        totalEntries = readUint64LE(z64View, 32);
        cdSize = readUint64LE(z64View, 40);
        cdOffset = readUint64LE(z64View, 48);
      }
    }
  }

  if (cdOffset + cdSize > zipFile.size) {
    throw new Error("El directorio central del archivo ZIP está truncado.");
  }

  // 3. Leer el Central Directory completo (solo metadatos, típicamente unos pocos MB).
  const cdBuf = await zipFile.slice(cdOffset, cdOffset + cdSize).arrayBuffer();
  const cdView = new DataView(cdBuf);
  const cdBytes = new Uint8Array(cdBuf);
  const decoder = new TextDecoder("utf-8", { fatal: false });

  const entries: ZipEntry[] = [];
  let pos = 0;

  for (let i = 0; i < totalEntries && pos + 46 <= cdBuf.byteLength; i++) {
    if (cdView.getUint32(pos, true) !== SIG_CENTRAL_DIR) break;

    const compressionMethod = cdView.getUint16(pos + 10, true);
    const dosTime = cdView.getUint16(pos + 12, true);
    const dosDate = cdView.getUint16(pos + 14, true);
    let compressedSize = cdView.getUint32(pos + 20, true);
    let uncompressedSize = cdView.getUint32(pos + 24, true);
    const nameLen = cdView.getUint16(pos + 28, true);
    const extraLen = cdView.getUint16(pos + 30, true);
    const commentLen = cdView.getUint16(pos + 32, true);
    let localHeaderOffset = cdView.getUint32(pos + 42, true);

    const rawName = decoder.decode(cdBytes.subarray(pos + 46, pos + 46 + nameLen));

    // Leer ZIP64 Extra Field (0x0001) si algún campo es 0xffffffff.
    if (
      uncompressedSize === 0xffffffff ||
      compressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      let extraPos = pos + 46 + nameLen;
      const extraEnd = extraPos + extraLen;
      while (extraPos + 4 <= extraEnd) {
        const headerId = cdView.getUint16(extraPos, true);
        const dataSize = cdView.getUint16(extraPos + 2, true);
        extraPos += 4;
        if (headerId === 0x0001) {
          let fieldPos = extraPos;
          if (uncompressedSize === 0xffffffff && fieldPos + 8 <= extraPos + dataSize) {
            uncompressedSize = readUint64LE(cdView, fieldPos);
            fieldPos += 8;
          }
          if (compressedSize === 0xffffffff && fieldPos + 8 <= extraPos + dataSize) {
            compressedSize = readUint64LE(cdView, fieldPos);
            fieldPos += 8;
          }
          if (localHeaderOffset === 0xffffffff && fieldPos + 8 <= extraPos + dataSize) {
            localHeaderOffset = readUint64LE(cdView, fieldPos);
          }
          break;
        }
        extraPos += dataSize;
      }
    }

    pos += 46 + nameLen + extraLen + commentLen;

    const path = normalizeZipPath(rawName);
    if (!path || path.endsWith("/")) continue; // directorio
    if (path.startsWith("__MACOSX/") || path.includes("/._")) continue;

    const name = path.split("/").pop() ?? path;
    const lastModified = dosDateTimeToMs(dosTime, dosDate);
    const entryCompressedSize = compressedSize;
    const entryUncompressedSize = uncompressedSize;
    const entryLocalOffset = localHeaderOffset;
    const entryMethod = compressionMethod;

    const readDataBlob = async (): Promise<Blob> => {
      const lhBuf = await zipFile.slice(entryLocalOffset, entryLocalOffset + 30).arrayBuffer();
      const lhView = new DataView(lhBuf);
      if (lhView.getUint32(0, true) !== SIG_LOCAL_HEADER) {
        throw new Error(`Cabecera local inválida para ${name}`);
      }
      const lhNameLen = lhView.getUint16(26, true);
      const lhExtraLen = lhView.getUint16(28, true);
      const dataStart = entryLocalOffset + 30 + lhNameLen + lhExtraLen;
      const slice = zipFile.slice(dataStart, dataStart + entryCompressedSize);

      if (entryMethod === 0) {
        return slice;
      }
      if (entryMethod === 8) {
        const inflated = await decompressRawDeflate(slice);
        return new Blob([inflated]);
      }
      throw new Error(`Método de compresión ZIP no soportado (${entryMethod}) en ${name}.`);
    };

    entries.push({
      path,
      name,
      size: entryUncompressedSize,
      lastModified,
      compressionMethod: entryMethod,
      getFile: async () => {
        const blob = await readDataBlob();
        return new File([blob], name, { lastModified });
      },
      getText: async () => {
        const blob = await readDataBlob();
        return blob.text();
      },
    });
  }

  return entries;
}
