import { ALLOWED_EXTENSIONS, VIDEO_EXTENSIONS } from "@photos/shared";
import type { SourceEntry } from "./entries";

/**
 * Metadatos extraídos de un archivo lateral `.json` de Google Takeout.
 */
export type TakeoutSidecarMetadata = {
  takenAt: number | null;
  caption: string | null;
  isFavorite: boolean;
  latitude: number | null;
  longitude: number | null;
  trashed: boolean;
  title: string | null;
};

/**
 * Elemento multimedia descubierto en el paquete Takeout con su `.json` lateral
 * asociado (si existe) y el álbum inferido de su carpeta.
 */
export type TakeoutMediaItem = {
  /** Ruta relativa original dentro de la carpeta o ZIP. */
  path: string;
  /** Nombre del archivo multimedia. */
  name: string;
  /** Extensión normalizada en minúsculas (siempre en ALLOWED_EXTENSIONS). */
  ext: string;
  mediaType: "photo" | "video";
  size: number;
  lastModified: number;
  /** True si forma parte de un Live Photo (HEIC/JPG + MOV/MP4) o Motion Photo (.MP.jpg). */
  isLiveOrMotion: boolean;
  /** Álbum de usuario inferido (null si pertenece a una carpeta anual o raíz). */
  albumTitle: string | null;
  /** Metadatos leídos del `.json` lateral (null si no se encontró sidecar). */
  metadata: TakeoutSidecarMetadata | null;
  /** Acceso perezoso al `File` real para hashear y subir. */
  getFile: () => Promise<File>;
};

export type TakeoutParseResult = {
  items: TakeoutMediaItem[];
  /** Álbumes únicos detectados en el paquete Takeout. */
  albums: string[];
  /** Cantidad de archivos con sidecar JSON emparejado. */
  matchedSidecars: number;
  /** Cantidad de elementos omitidos (papelera, formatos no soportados, etc.). */
  skippedUnsupported: number;
  skippedTrashed: number;
  /** Cantidad de elementos Live Photo / Motion Photo detectados. */
  liveOrMotionCount: number;
  /** Cantidad de archivos HEIC/HEIF detectados. */
  heicCount: number;
};

const ALLOWED_SET = new Set<string>(ALLOWED_EXTENSIONS);
const VIDEO_SET = new Set<string>(VIDEO_EXTENSIONS);

/**
 * Carpetas anuales generadas por Google Takeout en varios idiomas:
 * NO deben convertirse en álbumes de usuario.
 */
const YEAR_FOLDER_RE =
  /^(photos from|fotos de|photos de|fotos aus|foto's uit|foto del|fotos van|bilder von|fotos do|fotos da)\s+\d{4}$/i;

/** Carpetas de sistema de Google Takeout que no son álbumes de usuario. */
const SYSTEM_FOLDERS = new Set([
  "takeout",
  "google photos",
  "google fotos",
  "archive",
  "archivo",
  "trash",
  "papelera",
  "bin",
  "locked folder",
  "carpeta privada",
  "print subscriptions",
  "failed videos",
  "videos con error",
  "untitled",
  "sin título",
]);

const TRASH_FOLDERS = new Set(["trash", "papelera", "bin"]);

/** Sufijos de edición que Google Takeout añade al exportar fotos editadas. */
const EDITED_SUFFIX_RE = /-(edited|editado|modifié|bearbeitet|modificato|bewerkt|editada)$/i;

/**
 * Parsea el JSON de un archivo lateral de Google Takeout de forma tolerante.
 */
export function parseTakeoutSidecarJson(raw: string): TakeoutSidecarMetadata | null {
  try {
    const data = JSON.parse(raw) as Record<string, unknown>;
    if (!data || typeof data !== "object") return null;

    const parseTimestampMs = (obj: unknown): number | null => {
      if (!obj || typeof obj !== "object") return null;
      const ts = Number((obj as { timestamp?: string | number }).timestamp);
      if (!Number.isFinite(ts) || ts <= 0) return null;
      // Google Takeout usa segundos Unix; si ya viniera en ms (>1e12) lo respetamos.
      return ts > 1_000_000_000_000 ? Math.round(ts) : Math.round(ts * 1000);
    };

    const takenAt =
      parseTimestampMs(data.photoTakenTime) ?? parseTimestampMs(data.creationTime) ?? null;

    const rawDesc = typeof data.description === "string" ? data.description.trim() : "";
    const caption = rawDesc.length > 0 ? rawDesc.slice(0, 1000) : null;

    const isFavorite = data.favorited === true;
    const trashed = data.trashed === true;
    const title = typeof data.title === "string" && data.title.trim() ? data.title.trim() : null;

    const parseGeo = (obj: unknown): { lat: number; lng: number } | null => {
      if (!obj || typeof obj !== "object") return null;
      const lat = Number((obj as { latitude?: number }).latitude);
      const lng = Number((obj as { longitude?: number }).longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
      // Google Takeout rellena 0.0, 0.0 cuando no hay coordenadas GPS.
      if (lat === 0 && lng === 0) return null;
      if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
      return { lat, lng };
    };

    const geo = parseGeo(data.geoData) ?? parseGeo(data.geoDataExif);

    return {
      takenAt,
      caption,
      isFavorite,
      latitude: geo?.lat ?? null,
      longitude: geo?.lng ?? null,
      trashed,
      title,
    };
  } catch {
    return null;
  }
}

/**
 * Extrae el título de álbum desde `metadata.json` de una carpeta Takeout.
 */
function parseAlbumMetadataTitle(raw: string): string | null {
  try {
    const data = JSON.parse(raw) as { title?: unknown };
    if (typeof data?.title === "string" && data.title.trim().length > 0) {
      return data.title.trim().slice(0, 100);
    }
    return null;
  } catch {
    return null;
  }
}

function splitDirAndName(path: string): { dir: string; name: string } {
  const idx = path.lastIndexOf("/");
  if (idx === -1) return { dir: "", name: path };
  return { dir: path.slice(0, idx), name: path.slice(idx + 1) };
}

function isInTrashFolder(dir: string): boolean {
  if (!dir) return false;
  return dir.split("/").some((seg) => TRASH_FOLDERS.has(seg.trim().toLowerCase()));
}

function inferAlbumTitle(dir: string, albumMetaTitles: Map<string, string>): string | null {
  if (!dir) return null;
  const fromMeta = albumMetaTitles.get(dir);
  const folderName = dir.split("/").pop()?.trim() ?? "";
  if (!folderName) return null;

  const lower = folderName.toLowerCase();
  if (YEAR_FOLDER_RE.test(folderName) || SYSTEM_FOLDERS.has(lower)) {
    // Si tiene metadata.json explícito con título no vacío que no sea carpeta anual ni sistema, úsalo.
    if (fromMeta && !YEAR_FOLDER_RE.test(fromMeta) && !SYSTEM_FOLDERS.has(fromMeta.toLowerCase())) {
      return fromMeta;
    }
    return null;
  }

  return (fromMeta || folderName).slice(0, 100);
}

/**
 * Genera candidatos de nombre de archivo `.json` lateral para un archivo multimedia
 * siguiendo todas las variantes conocidas de Google Takeout:
 * - Clásico: `IMG_1234.JPG.json`
 * - 2024/2025: `IMG_1234.JPG.supplemental-metadata.json` (y truncamientos)
 * - Duplicados numerados: `IMG_1234(1).JPG` -> `IMG_1234.JPG(1).json` y `IMG_1234.JPG.supplemental-metadata(1).json`
 * - Editados: `IMG_1234-edited.JPG` -> `IMG_1234.JPG.json`
 * - Live Photo video: `IMG_1234.MOV` / `.MP4` -> `IMG_1234.HEIC.json` / `IMG_1234.JPG.json`
 */
function findSidecarInDir(
  mediaName: string,
  dirJsonEntries: Map<string, SourceEntry>,
  dirJsonByTitle: Map<string, SourceEntry>,
): SourceEntry | null {
  if (dirJsonEntries.size === 0) return null;

  const lowerName = mediaName.toLowerCase();

  // 1. Coincidencia exacta por campo `title` dentro del JSON (la más fiable cuando existe).
  const byTitle = dirJsonByTitle.get(lowerName);
  if (byTitle) return byTitle;

  // Helper para probar un nombre base contra sufijos clásicos y supplemental-metadata.
  const tryBase = (name: string): SourceEntry | null => {
    const low = name.toLowerCase();
    const direct =
      dirJsonEntries.get(`${low}.json`) ?? dirJsonEntries.get(`${low}.supplemental-metadata.json`);
    if (direct) return direct;

    // Truncamiento de Google Takeout a ~46 caracteres antes de `.json` o `.supplemental-metadata.json`.
    for (const [jsonLower, entry] of dirJsonEntries) {
      if (jsonLower.startsWith(`${low}.suppl`) && jsonLower.endsWith(".json")) {
        return entry;
      }
      if (jsonLower.startsWith(`${low}.s`) && jsonLower.endsWith(".json")) {
        return entry;
      }
    }

    // Truncamiento del propio nombre del archivo (46 chars + .json)
    if (low.length > 46) {
      const truncated = low.slice(0, 46);
      const hit = dirJsonEntries.get(`${truncated}.json`);
      if (hit) return hit;
    }

    return null;
  };

  // 2. Coincidencia directa (`IMG_1234.JPG.json`, `IMG_1234.JPG.supplemental-metadata.json`).
  const directHit = tryBase(mediaName);
  if (directHit) return directHit;

  // 3. Duplicado numerado: `IMG_1234(1).JPG` -> `IMG_1234.JPG(1).json` / `IMG_1234.JPG.supplemental-metadata(1).json`
  const dotIdx = mediaName.lastIndexOf(".");
  if (dotIdx > 0) {
    const stem = mediaName.slice(0, dotIdx);
    const ext = mediaName.slice(dotIdx); // incluye el punto

    const dupMatch = stem.match(/^(.*)(\(\d+\))$/);
    if (dupMatch) {
      const [, baseStem, numSuffix] = dupMatch;
      const reordered = `${baseStem}${ext}${numSuffix}`.toLowerCase();
      const dupHit =
        dirJsonEntries.get(`${reordered}.json`) ??
        dirJsonEntries.get(
          `${baseStem}${ext}.supplemental-metadata${numSuffix}.json`.toLowerCase(),
        ) ??
        tryBase(`${baseStem}${ext}`);
      if (dupHit) return dupHit;
    }

    // 4. Foto editada: `IMG_1234-edited.JPG` -> `IMG_1234.JPG.json`
    if (EDITED_SUFFIX_RE.test(stem)) {
      const origStem = stem.replace(EDITED_SUFFIX_RE, "");
      const editedHit =
        dirJsonByTitle.get(`${origStem}${ext}`.toLowerCase()) ?? tryBase(`${origStem}${ext}`);
      if (editedHit) return editedHit;
    }

    // 5. Video acompañante de Live Photo (`IMG_1234.MOV` o `.MP4` -> sidecar de `IMG_1234.HEIC` / `.JPG`)
    const extLower = ext.slice(1).toLowerCase();
    if (VIDEO_SET.has(extLower)) {
      for (const photoExt of [".heic", ".heif", ".jpg", ".jpeg", ".png"]) {
        const companionName = `${stem}${photoExt}`;
        const compHit = dirJsonByTitle.get(companionName.toLowerCase()) ?? tryBase(companionName);
        if (compHit) return compHit;
      }
    }
  }

  return null;
}

function isMotionPhotoName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.endsWith(".mp.jpg") ||
    lower.endsWith(".mp.jpeg") ||
    lower.startsWith("mvimg_") ||
    /\.mp\.\w+$/.test(lower)
  );
}

/**
 * Analiza todas las entradas de una carpeta o ZIP(s) de Google Takeout,
 * empareja los `.json` laterales, detecta Live Photos / Motion Photos y álbumes.
 */
export async function parseTakeoutEntries(
  entries: SourceEntry[],
  onProgress?: (parsed: number, total: number) => void,
): Promise<TakeoutParseResult> {
  // 1. Indexar archivos JSON por directorio y separar `metadata.json` de álbumes.
  const jsonByDir = new Map<string, Map<string, SourceEntry>>();
  const albumMetaEntries = new Map<string, SourceEntry>();
  const mediaEntries: { entry: SourceEntry; dir: string; name: string; ext: string }[] = [];
  const photoStemsByDir = new Map<string, Set<string>>();

  let skippedUnsupported = 0;
  let skippedTrashed = 0;

  for (const entry of entries) {
    const { dir, name } = splitDirAndName(entry.path);
    const lowerName = name.toLowerCase();

    if (lowerName === "metadata.json") {
      albumMetaEntries.set(dir, entry);
      continue;
    }

    if (lowerName.endsWith(".json")) {
      let dirMap = jsonByDir.get(dir);
      if (!dirMap) {
        dirMap = new Map();
        jsonByDir.set(dir, dirMap);
      }
      dirMap.set(lowerName, entry);
      continue;
    }

    if (isInTrashFolder(dir)) {
      skippedTrashed++;
      continue;
    }

    const dotIdx = name.lastIndexOf(".");
    const ext = dotIdx > 0 ? name.slice(dotIdx + 1).toLowerCase() : "";
    if (!ext || !ALLOWED_SET.has(ext)) {
      // Ignorar archivos auxiliares de Takeout (.html, .txt, .csv, .ds_store, etc.)
      if (ext && ext !== "ds_store" && ext !== "html" && ext !== "txt" && ext !== "csv") {
        skippedUnsupported++;
      }
      continue;
    }

    mediaEntries.push({ entry, dir, name, ext });

    if (!VIDEO_SET.has(ext)) {
      const stem = name.slice(0, dotIdx).toLowerCase();
      let stems = photoStemsByDir.get(dir);
      if (!stems) {
        stems = new Set();
        photoStemsByDir.set(dir, stems);
      }
      stems.add(stem);
    }
  }

  // 2. Leer `metadata.json` de cada carpeta de álbum.
  const albumMetaTitles = new Map<string, string>();
  for (const [dir, metaEntry] of albumMetaEntries) {
    try {
      const title = parseAlbumMetadataTitle(await metaEntry.getText());
      if (title) albumMetaTitles.set(dir, title);
    } catch {
      // Ignorar metadata.json ilegible
    }
  }

  // 3. Cachear parseo de JSONs por directorio (incluyendo índice por `title`).
  const parsedJsonCache = new Map<SourceEntry, TakeoutSidecarMetadata | null>();
  const jsonByTitlePerDir = new Map<string, Map<string, SourceEntry>>();

  const getDirTitleMap = async (dir: string): Promise<Map<string, SourceEntry>> => {
    const cached = jsonByTitlePerDir.get(dir);
    if (cached) return cached;

    const titleMap = new Map<string, SourceEntry>();
    const dirJsons = jsonByDir.get(dir);
    if (dirJsons) {
      for (const jsonEntry of dirJsons.values()) {
        try {
          const parsed = parseTakeoutSidecarJson(await jsonEntry.getText());
          parsedJsonCache.set(jsonEntry, parsed);
          if (parsed?.title) {
            titleMap.set(parsed.title.toLowerCase(), jsonEntry);
          }
        } catch {
          parsedJsonCache.set(jsonEntry, null);
        }
      }
    }
    jsonByTitlePerDir.set(dir, titleMap);
    return titleMap;
  };

  // 4. Emparejar cada archivo multimedia con su JSON y álbum.
  const items: TakeoutMediaItem[] = [];
  const albumSet = new Set<string>();
  let matchedSidecars = 0;
  let liveOrMotionCount = 0;
  let heicCount = 0;

  const total = mediaEntries.length;
  for (let i = 0; i < total; i++) {
    const { entry, dir, name, ext } = mediaEntries[i];
    const dirJsons = jsonByDir.get(dir) ?? new Map<string, SourceEntry>();
    const dirTitleMap = await getDirTitleMap(dir);

    const sidecarEntry = findSidecarInDir(name, dirJsons, dirTitleMap);
    let metadata: TakeoutSidecarMetadata | null = null;
    if (sidecarEntry) {
      if (parsedJsonCache.has(sidecarEntry)) {
        metadata = parsedJsonCache.get(sidecarEntry) ?? null;
      } else {
        try {
          metadata = parseTakeoutSidecarJson(await sidecarEntry.getText());
        } catch {
          metadata = null;
        }
        parsedJsonCache.set(sidecarEntry, metadata);
      }
    }

    if (metadata?.trashed) {
      skippedTrashed++;
      continue;
    }

    if (metadata) matchedSidecars++;

    const mediaType: "photo" | "video" = VIDEO_SET.has(ext) ? "video" : "photo";
    const stem = name.slice(0, name.lastIndexOf(".")).toLowerCase();
    const isLiveCompanion = mediaType === "video" && Boolean(photoStemsByDir.get(dir)?.has(stem));
    const isLiveOrMotion = isLiveCompanion || isMotionPhotoName(name);
    if (isLiveOrMotion) liveOrMotionCount++;
    if (ext === "heic" || ext === "heif") heicCount++;

    const albumTitle = inferAlbumTitle(dir, albumMetaTitles);
    if (albumTitle) albumSet.add(albumTitle);

    items.push({
      path: entry.path,
      name,
      ext,
      mediaType,
      size: entry.size,
      lastModified: entry.lastModified,
      isLiveOrMotion,
      albumTitle,
      metadata,
      getFile: entry.getFile,
    });

    if ((i + 1) % 50 === 0 || i === total - 1) {
      onProgress?.(i + 1, total);
    }
  }

  return {
    items,
    albums: Array.from(albumSet).sort((a, b) => a.localeCompare(b, "es")),
    matchedSidecars,
    skippedUnsupported,
    skippedTrashed,
    liveOrMotionCount,
    heicCount,
  };
}
