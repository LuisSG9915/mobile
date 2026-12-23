import {
  type AllowedExtension,
  MIME_BY_EXT,
  MULTIPART_THRESHOLD_BYTES,
  type UploadInitInput,
} from "@photos/shared";
import { ApiError, api } from "../../api/client";
import { queryClient } from "../../lib/query-client";
import { toWallClockUtc } from "../../lib/wall-clock";
import {
  mapWithConcurrency,
  PART_PRESIGN_BATCH_SIZE,
  PART_UPLOAD_CONCURRENCY,
} from "../../queue/shared";
import { sha256File } from "../hash";
import { makeWebPreview } from "../thumb";
import { uploadBlob, uploadPartBlob } from "../upload";
import { makeThumbForTakeout } from "./media-fallback";
import type { TakeoutMediaItem } from "./parser";

export type TakeoutImportPhase =
  | "hashing"
  | "deduplicating"
  | "uploading"
  | "albums"
  | "done"
  | "cancelled";

export type TakeoutProgress = {
  phase: TakeoutImportPhase;
  current: number;
  total: number;
  currentFileName: string;
  imported: number;
  duplicated: number;
  failed: number;
  albumsCreated: number;
};

export type TakeoutFailedItem = {
  item: TakeoutMediaItem;
  reason: string;
};

export type TakeoutAlbumSummary = {
  id: string;
  title: string;
  mediaCount: number;
  created: boolean;
};

export type TakeoutImportReport = {
  imported: number;
  duplicated: number;
  failed: TakeoutFailedItem[];
  albumsCreated: TakeoutAlbumSummary[];
  albumsUpdated: TakeoutAlbumSummary[];
  cancelled: boolean;
  /** Estadísticas de metadatos aplicados en la importación. */
  metadataStats: {
    withTakenTime: number;
    withCaption: number;
    favorites: number;
    withGps: number;
    heicHevcFallback: number;
  };
};

type UniqueWorkItem = {
  sha256: string;
  primary: TakeoutMediaItem;
  file: File;
  takenAt: number;
  caption: string | null;
  isFavorite: boolean;
  latitude: number | null;
  longitude: number | null;
  albums: Set<string>;
};

const CHECK_HASHES_BATCH_SIZE = 100;
const ALBUM_MEDIA_BATCH_SIZE = 500;

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("Importación cancelada.", "AbortError");
  }
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err instanceof DOMException && err.name === "AbortError") return true;
  if (err instanceof Error && err.message === "Subida cancelada.") return true;
  return false;
}

function refreshQueriesAfterImport(): void {
  try {
    void queryClient.invalidateQueries({ queryKey: ["timeline"] }).catch(() => {});
    void queryClient.invalidateQueries({ queryKey: ["timeline-months"] }).catch(() => {});
    void queryClient.invalidateQueries({ queryKey: ["albums"] }).catch(() => {});
    void queryClient.invalidateQueries({ queryKey: ["stats"] }).catch(() => {});
    void queryClient.invalidateQueries({ queryKey: ["storage"] }).catch(() => {});
    void queryClient.invalidateQueries({ queryKey: ["locations"] }).catch(() => {});
    void queryClient.invalidateQueries({ queryKey: ["places"] }).catch(() => {});
  } catch {
    // Ignorar en entornos de test sin QueryClient montado
  }
}

async function uploadSingleOrMultipart(
  work: UniqueWorkItem,
  signal?: AbortSignal,
): Promise<{ status: "imported" | "duplicate"; id: string; usedFallback: boolean }> {
  const { primary, file, sha256 } = work;
  const ext = primary.ext as AllowedExtension;
  const mimeType = file.type || MIME_BY_EXT[ext] || "application/octet-stream";

  const thumb = await makeThumbForTakeout(primary.mediaType, ext, file);
  throwIfAborted(signal);

  const preview = thumb.isFallback ? null : await makeWebPreview(primary.mediaType, file);
  throwIfAborted(signal);

  const payload: UploadInitInput = {
    sha256,
    mediaType: primary.mediaType,
    mimeType,
    ext,
    fileSize: file.size,
    thumbSize: thumb.bytes,
    ...(preview ? { previewSize: preview.bytes } : {}),
    takenAt: work.takenAt,
    latitude: work.latitude,
    longitude: work.longitude,
    width: thumb.width,
    height: thumb.height,
    durationMs: thumb.durationMs,
    thumbhash: thumb.thumbhash,
    ...(work.caption ? { caption: work.caption } : {}),
    ...(work.isFavorite ? { isFavorite: true } : {}),
  };

  // Archivos grandes (> 20 MB): subida multipart reanudable
  if (file.size > MULTIPART_THRESHOLD_BYTES) {
    const init = await api.multipartInit(payload, { signal });
    throwIfAborted(signal);

    if (init.status === "duplicate") {
      return { status: "duplicate", id: init.id, usedFallback: thumb.isFallback };
    }

    await uploadBlob(init.thumb, thumb.blob, undefined, signal);
    throwIfAborted(signal);

    if (init.preview && preview) {
      await uploadBlob(init.preview, preview.blob, undefined, signal);
      throwIfAborted(signal);
    }

    const partNumbers: number[] = [];
    for (let p = 1; p <= init.totalParts; p++) partNumbers.push(p);

    const completedParts: { partNumber: number; etag: string }[] = [];

    for (let offset = 0; offset < partNumbers.length; offset += PART_PRESIGN_BATCH_SIZE) {
      const batch = partNumbers.slice(offset, offset + PART_PRESIGN_BATCH_SIZE);
      const { parts } = await api.multipartPresignParts(
        { id: init.id, uploadId: init.uploadId, partNumbers: batch },
        { signal },
      );
      throwIfAborted(signal);

      await mapWithConcurrency(parts, PART_UPLOAD_CONCURRENCY, async (part) => {
        throwIfAborted(signal);
        const start = (part.partNumber - 1) * init.partSize;
        const end = Math.min(file.size, start + init.partSize);
        const slice = file.slice(start, end);
        const etag = await uploadPartBlob(part.url, slice, undefined, signal);
        completedParts.push({ partNumber: part.partNumber, etag });
      });
    }

    completedParts.sort((a, b) => a.partNumber - b.partNumber);
    await api.multipartComplete(
      { id: init.id, uploadId: init.uploadId, parts: completedParts },
      { signal },
    );
    return { status: "imported", id: init.id, usedFallback: thumb.isFallback };
  }

  // Subida estándar (≤ 20 MB)
  const init = await api.initUpload(payload, { signal });
  throwIfAborted(signal);

  if (init.status === "duplicate") {
    return { status: "duplicate", id: init.id, usedFallback: thumb.isFallback };
  }

  await uploadBlob(init.thumb, thumb.blob, undefined, signal);
  throwIfAborted(signal);

  if (init.preview && preview) {
    await uploadBlob(init.preview, preview.blob, undefined, signal);
    throwIfAborted(signal);
  }

  await uploadBlob(init.original, file, undefined, signal);
  throwIfAborted(signal);

  await api.completeUpload(init.id, { signal });
  return { status: "imported", id: init.id, usedFallback: thumb.isFallback };
}

async function fetchAllUserAlbums(): Promise<Map<string, { id: string; title: string }>> {
  const byLowerTitle = new Map<string, { id: string; title: string }>();
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const res = await api.albums({ cursor, limit: 100 });
    for (const a of res.albums) {
      byLowerTitle.set(a.title.trim().toLowerCase(), { id: a.id, title: a.title });
    }
    if (!res.nextCursor) break;
    cursor = res.nextCursor;
  }
  return byLowerTitle;
}

/**
 * Ejecuta la importación completa de Google Takeout:
 * 1. Calcula SHA-256 incremental por archivo y consolida copias repetidas entre carpetas.
 * 2. Deduplica en lote contra la nube vía `POST /v1/uploads/check-hashes`.
 * 3. Sube los archivos nuevos (estándar o multipart >20 MB) conservando fecha real,
 *    descripción, favorito y GPS del `.json` lateral.
 * 4. Crea o actualiza los álbumes detectados asociando tanto fotos nuevas como duplicadas.
 */
export async function runTakeoutImport(
  items: TakeoutMediaItem[],
  opts?: {
    signal?: AbortSignal;
    onProgress?: (progress: TakeoutProgress) => void;
  },
): Promise<TakeoutImportReport> {
  const signal = opts?.signal;
  const failed: TakeoutFailedItem[] = [];
  const albumsCreated: TakeoutAlbumSummary[] = [];
  const albumsUpdated: TakeoutAlbumSummary[] = [];
  const metadataStats = {
    withTakenTime: 0,
    withCaption: 0,
    favorites: 0,
    withGps: 0,
    heicHevcFallback: 0,
  };

  let imported = 0;
  let duplicated = 0;
  let cancelled = false;

  const emit = (
    phase: TakeoutImportPhase,
    current: number,
    total: number,
    currentFileName: string,
  ) => {
    opts?.onProgress?.({
      phase,
      current,
      total,
      currentFileName,
      imported,
      duplicated,
      failed: failed.length,
      albumsCreated: albumsCreated.length,
    });
  };

  // 1. Fase de hash + deduplicación interna entre carpetas del Takeout
  const uniqueBySha = new Map<string, UniqueWorkItem>();
  const shaOrder: string[] = [];

  for (let i = 0; i < items.length; i++) {
    if (signal?.aborted) {
      cancelled = true;
      break;
    }
    const item = items[i];
    emit("hashing", i + 1, items.length, item.name);

    try {
      const file = await item.getFile();
      throwIfAborted(signal);
      if (file.size <= 0) {
        failed.push({ item, reason: "El archivo está vacío (0 bytes)." });
        continue;
      }

      const sha256 = await sha256File(file);
      throwIfAborted(signal);

      const existingWork = uniqueBySha.get(sha256);
      if (existingWork) {
        // La misma foto aparece en otra carpeta (ej. carpeta de año + carpeta de álbum):
        // fusionamos álbumes y metadatos sin volver a subirla.
        if (item.albumTitle) existingWork.albums.add(item.albumTitle);
        if (!existingWork.caption && item.metadata?.caption) {
          existingWork.caption = item.metadata.caption;
        }
        if (item.metadata?.isFavorite) existingWork.isFavorite = true;
        if (existingWork.latitude == null && item.metadata?.latitude != null) {
          existingWork.latitude = item.metadata.latitude;
          existingWork.longitude = item.metadata.longitude;
        }
        if (!existingWork.primary.metadata?.takenAt && item.metadata?.takenAt) {
          existingWork.takenAt = toWallClockUtc(item.metadata.takenAt);
        }
        continue;
      }

      const albums = new Set<string>();
      if (item.albumTitle) albums.add(item.albumTitle);

      uniqueBySha.set(sha256, {
        sha256,
        primary: item,
        file,
        takenAt: toWallClockUtc(item.metadata?.takenAt ?? item.lastModified ?? Date.now()),
        caption: item.metadata?.caption ?? null,
        isFavorite: Boolean(item.metadata?.isFavorite),
        latitude: item.metadata?.latitude ?? null,
        longitude: item.metadata?.longitude ?? null,
        albums,
      });
      shaOrder.push(sha256);
    } catch (err) {
      if (isAbortError(err, signal)) {
        cancelled = true;
        break;
      }
      failed.push({
        item,
        reason: err instanceof Error ? err.message : "No se pudo leer el archivo.",
      });
    }
  }

  // 2. Fase de deduplicación por lotes contra la nube
  const remoteIdBySha = new Map<string, string>();
  const toUpload: UniqueWorkItem[] = [];

  if (!cancelled && shaOrder.length > 0) {
    for (let offset = 0; offset < shaOrder.length; offset += CHECK_HASHES_BATCH_SIZE) {
      if (signal?.aborted) {
        cancelled = true;
        break;
      }
      const batch = shaOrder.slice(offset, offset + CHECK_HASHES_BATCH_SIZE);
      emit("deduplicating", Math.min(offset + batch.length, shaOrder.length), shaOrder.length, "");
      try {
        const { existing } = await api.checkHashes(batch, { signal });
        for (const hit of existing) {
          remoteIdBySha.set(hit.sha256, hit.id);
        }
      } catch (err) {
        if (isAbortError(err, signal)) {
          cancelled = true;
          break;
        }
        // Si falla el pre-chequeo de red, seguimos: /uploads/init también deduplica por SHA-256.
      }
    }

    for (const sha of shaOrder) {
      const work = uniqueBySha.get(sha);
      if (!work) continue;
      if (remoteIdBySha.has(sha)) {
        duplicated++;
      } else {
        toUpload.push(work);
      }
    }
  }

  // 3. Fase de subida de archivos nuevos
  if (!cancelled) {
    for (let i = 0; i < toUpload.length; i++) {
      if (signal?.aborted) {
        cancelled = true;
        break;
      }
      const work = toUpload[i];
      emit("uploading", i + 1, toUpload.length, work.primary.name);

      try {
        const result = await uploadSingleOrMultipart(work, signal);
        remoteIdBySha.set(work.sha256, result.id);

        if (result.status === "duplicate") {
          duplicated++;
        } else {
          imported++;
          if (work.primary.metadata?.takenAt) metadataStats.withTakenTime++;
          if (work.caption) metadataStats.withCaption++;
          if (work.isFavorite) metadataStats.favorites++;
          if (work.latitude != null && work.longitude != null) metadataStats.withGps++;
          if (result.usedFallback) metadataStats.heicHevcFallback++;
        }
      } catch (err) {
        if (isAbortError(err, signal)) {
          cancelled = true;
          break;
        }
        const reason =
          err instanceof ApiError
            ? err.message
            : err instanceof Error
              ? err.message
              : "Error al subir el archivo.";
        failed.push({ item: work.primary, reason });

        // Errores fatales de cuenta/cuota: detener la corrida para no quemar peticiones
        if (
          err instanceof ApiError &&
          (err.status === 401 ||
            err.code === "email_unverified" ||
            (err.status === 413 && err.code === "quota_exceeded"))
        ) {
          break;
        }
      }
    }
  }

  // 4. Fase de creación/actualización de álbumes
  const albumToMediaIds = new Map<string, Set<string>>();
  for (const [sha, work] of uniqueBySha) {
    const remoteId = remoteIdBySha.get(sha);
    if (!remoteId || work.albums.size === 0) continue;
    for (const title of work.albums) {
      let set = albumToMediaIds.get(title);
      if (!set) {
        set = new Set();
        albumToMediaIds.set(title, set);
      }
      set.add(remoteId);
    }
  }

  if (!cancelled && albumToMediaIds.size > 0) {
    try {
      const existingAlbums = await fetchAllUserAlbums();
      const albumEntries = Array.from(albumToMediaIds.entries());

      for (let i = 0; i < albumEntries.length; i++) {
        if (signal?.aborted) {
          cancelled = true;
          break;
        }
        const [title, idSet] = albumEntries[i];
        const mediaIds = Array.from(idSet);
        emit("albums", i + 1, albumEntries.length, title);

        const existing = existingAlbums.get(title.trim().toLowerCase());
        if (existing) {
          for (let offset = 0; offset < mediaIds.length; offset += ALBUM_MEDIA_BATCH_SIZE) {
            await api.addAlbumMedia(
              existing.id,
              mediaIds.slice(offset, offset + ALBUM_MEDIA_BATCH_SIZE),
            );
          }
          albumsUpdated.push({
            id: existing.id,
            title: existing.title,
            mediaCount: mediaIds.length,
            created: false,
          });
        } else {
          const firstBatch = mediaIds.slice(0, ALBUM_MEDIA_BATCH_SIZE);
          const created = await api.createAlbum({ title, mediaIds: firstBatch });
          for (
            let offset = ALBUM_MEDIA_BATCH_SIZE;
            offset < mediaIds.length;
            offset += ALBUM_MEDIA_BATCH_SIZE
          ) {
            await api.addAlbumMedia(
              created.id,
              mediaIds.slice(offset, offset + ALBUM_MEDIA_BATCH_SIZE),
            );
          }
          existingAlbums.set(title.trim().toLowerCase(), { id: created.id, title: created.title });
          albumsCreated.push({
            id: created.id,
            title: created.title,
            mediaCount: mediaIds.length,
            created: true,
          });
        }
      }
    } catch (err) {
      if (isAbortError(err, signal)) {
        cancelled = true;
      }
    }
  }

  if (imported > 0 || albumsCreated.length > 0 || albumsUpdated.length > 0) {
    refreshQueriesAfterImport();
  }

  emit(cancelled ? "cancelled" : "done", items.length, items.length, "");

  return {
    imported,
    duplicated,
    failed,
    albumsCreated,
    albumsUpdated,
    cancelled,
    metadataStats,
  };
}
