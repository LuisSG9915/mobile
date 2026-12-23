import { readZipEntries } from "./zip-reader";

/**
 * Representación uniforme de un archivo encontrado en una carpeta arrastrada,
 * un selector de carpeta (`webkitdirectory`) o uno o varios `.zip` de Google Takeout.
 */
export type SourceEntry = {
  /** Ruta relativa normalizada con `/` (ej. `Takeout/Google Photos/Vacaciones/IMG_001.JPG`). */
  path: string;
  /** Nombre del archivo (último segmento). */
  name: string;
  /** Tamaño en bytes. */
  size: number;
  /** Fecha de modificación en epoch ms. */
  lastModified: number;
  /** Carga el `File` bajo demanda. */
  getFile: () => Promise<File>;
  /** Lee el archivo como texto UTF-8. */
  getText: () => Promise<string>;
};

function normalizePath(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+/g, "/");
}

function isZipFile(name: string): boolean {
  return name.toLowerCase().endsWith(".zip");
}

/**
 * Convierte una lista de `File` (de `<input type="file" webkitdirectory>` o selector de ZIPs)
 * en `SourceEntry[]`. Si algún archivo es `.zip`, lo expande perezosamente con `readZipEntries`.
 */
export async function collectEntriesFromFiles(
  files: FileList | File[],
  onProgress?: (scanned: number) => void,
): Promise<SourceEntry[]> {
  const entries: SourceEntry[] = [];
  let scanned = 0;

  for (const file of Array.from(files)) {
    const relPath = normalizePath(
      (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
    );
    if (!relPath || relPath.startsWith("__MACOSX/") || relPath.includes("/._")) continue;

    if (isZipFile(file.name)) {
      const zipEntries = await readZipEntries(file);
      for (const ze of zipEntries) {
        entries.push({
          path: ze.path,
          name: ze.name,
          size: ze.size,
          lastModified: ze.lastModified,
          getFile: ze.getFile,
          getText: ze.getText,
        });
        scanned++;
        if (scanned % 100 === 0) onProgress?.(scanned);
      }
    } else {
      entries.push({
        path: relPath,
        name: file.name,
        size: file.size,
        lastModified: file.lastModified || Date.now(),
        getFile: async () => file,
        getText: () => file.text(),
      });
      scanned++;
      if (scanned % 100 === 0) onProgress?.(scanned);
    }
  }

  onProgress?.(scanned);
  return entries;
}

// Tipos mínimos de la API no estándar webkitGetAsEntry (soportada en Chrome/Safari/Firefox/Edge).
type WebkitEntry = {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  fullPath: string;
  file?: (success: (file: File) => void, error?: (err: unknown) => void) => void;
  createReader?: () => {
    readEntries: (
      success: (entries: WebkitEntry[]) => void,
      error?: (err: unknown) => void,
    ) => void;
  };
};

async function readAllDirectoryEntries(dir: WebkitEntry): Promise<WebkitEntry[]> {
  if (!dir.createReader) return [];
  const reader = dir.createReader();
  const all: WebkitEntry[] = [];
  while (true) {
    const batch = await new Promise<WebkitEntry[]>((resolve, reject) => {
      reader.readEntries(resolve, reject);
    });
    if (batch.length === 0) break;
    all.push(...batch);
  }
  return all;
}

function readFileFromEntry(entry: WebkitEntry): Promise<File> {
  return new Promise((resolve, reject) => {
    if (!entry.file) {
      reject(new Error(`No se pudo leer ${entry.name}`));
      return;
    }
    entry.file(resolve, reject);
  });
}

async function walkEntry(
  entry: WebkitEntry,
  out: SourceEntry[],
  onProgress?: (scanned: number) => void,
): Promise<void> {
  if (entry.isFile) {
    const file = await readFileFromEntry(entry);
    const relPath = normalizePath(entry.fullPath || entry.name);
    if (!relPath || relPath.startsWith("__MACOSX/") || relPath.includes("/._")) return;

    if (isZipFile(file.name)) {
      const zipEntries = await readZipEntries(file);
      for (const ze of zipEntries) {
        out.push({
          path: ze.path,
          name: ze.name,
          size: ze.size,
          lastModified: ze.lastModified,
          getFile: ze.getFile,
          getText: ze.getText,
        });
        if (out.length % 100 === 0) onProgress?.(out.length);
      }
      return;
    }

    out.push({
      path: relPath,
      name: file.name,
      size: file.size,
      lastModified: file.lastModified || Date.now(),
      getFile: async () => file,
      getText: () => file.text(),
    });
    if (out.length % 100 === 0) onProgress?.(out.length);
    return;
  }

  if (entry.isDirectory) {
    if (entry.name === "__MACOSX") return;
    const children = await readAllDirectoryEntries(entry);
    for (const child of children) {
      await walkEntry(child, out, onProgress);
    }
  }
}

/**
 * Recolecta archivos desde un evento `drop` (`DataTransfer`), recorriendo
 * carpetas completas vía `webkitGetAsEntry()` y expandiendo cualquier `.zip`.
 */
export async function collectEntriesFromDataTransfer(
  dataTransfer: DataTransfer,
  onProgress?: (scanned: number) => void,
): Promise<SourceEntry[]> {
  const items = dataTransfer.items;
  if (items && items.length > 0) {
    const webkitEntries: WebkitEntry[] = [];
    for (const item of Array.from(items)) {
      const getAsEntry = (
        item as DataTransferItem & { webkitGetAsEntry?: () => WebkitEntry | null }
      ).webkitGetAsEntry;
      const entry = typeof getAsEntry === "function" ? getAsEntry.call(item) : null;
      if (entry) webkitEntries.push(entry);
    }
    if (webkitEntries.length > 0) {
      const out: SourceEntry[] = [];
      for (const entry of webkitEntries) {
        await walkEntry(entry, out, onProgress);
      }
      onProgress?.(out.length);
      return out;
    }
  }

  if (dataTransfer.files && dataTransfer.files.length > 0) {
    return collectEntriesFromFiles(dataTransfer.files, onProgress);
  }
  return [];
}
