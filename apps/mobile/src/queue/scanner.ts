import { ALLOWED_EXTENSIONS } from "@photos/shared";
import * as MediaLibrary from "expo-media-library/legacy";
import { useLibraryEvents } from "../lib/events";
import { resolveAssetCaptureTime } from "../lib/filename-date";
import { mediaAccessOf } from "../lib/media-access";
import { useSettings } from "../lib/store";
import { repairRestoredLinks } from "../restore/link";
import {
  clearQueue,
  type EnqueueInput,
  enqueueAssetsBatch,
  getActiveUserId,
  getLastScannedCreationTime,
  getLastScanTs,
  kvGet,
  kvSet,
  pruneQueueExcept,
  retryFailed,
  setLastScannedCreationTime,
  setLastScanTs,
} from "./db";
import { cancelQueue } from "./processor";
import type { ScanOptions, ScanResult } from "./types";

export type { ScanOptions, ScanResult } from "./types";

/** Margen de 24 horas para cubrir fotos indexadas tarde por el SO o recibidas con fecha anterior */
const SCAN_SAFETY_MARGIN_MS = 24 * 60 * 60 * 1000;

/** Acceso a la galería que tenía el último escaneo terminado, por usuario. */
const scanAccessKey = () => `scan_media_access:${getActiveUserId() ?? "anon"}`;

/**
 * true si ahora hay acceso completo y el último escaneo no lo tuvo (o es anterior a este registro):
 * hay fotos que quedaron fuera de la ventana incremental y toca recorrer toda la biblioteca.
 */
export async function needsRecoveryScan(): Promise<boolean> {
  const perm = await MediaLibrary.getPermissionsAsync(false, ["photo", "video"]);
  return mediaAccessOf(perm) === "all" && kvGet(scanAccessKey()) !== "all";
}

/**
 * Descubre assets nuevos y los encola en la base de datos local.
 *
 * Si opts.forceScan es true o es el primer escaneo (lastScan == 0), se recorre
 * toda la biblioteca sin filtro de fecha.
 * En escaneos periódicos o en segundo plano, se aplica un filtro incremental
 * `createdAfter = lastScanTs - 24h` para evitar paginar decenas de miles de
 * fotos en cada pasada y ahorrar batería/tiempo de CPU.
 *
 * La deduplicación final la garantiza el INSERT OR IGNORE por (user_id, asset_id).
 * Se omiten los assets cuya extensión no está soportada (RAW, AVIF…): subirlos
 * con el fallback de ext/mime los etiquetaría mal en R2.
 */
export function scanLibrary(opts: ScanOptions = {}): Promise<ScanResult> {
  // En serie: un escaneo completo puede durar más que la cadencia de 60 s y solo registra su avance
  // al terminar. Encadenar (en vez de descartar) conserva el forzado que sigue a un cambio de álbum.
  const run = scanChain.then(() => runScan(opts));
  scanChain = run.catch(() => {});
  return run;
}

let scanChain: Promise<unknown> = Promise.resolve();

async function runScan(opts: ScanOptions): Promise<ScanResult> {
  // Sin granularPermissions, Android chequea TODAS las declaradas en el
  // manifiesto (incluye READ_MEDIA_AUDIO) y la pasada saldría siempre vacía.
  const perm = await MediaLibrary.getPermissionsAsync(false, ["photo", "video"]);
  const access = mediaAccessOf(perm);
  if (access === "none") {
    kvSet(scanAccessKey(), access);
    return { added: 0, skipped: 0 };
  }
  const recovering = access === "all" && kvGet(scanAccessKey()) !== "all";
  // Con acceso parcial se recorre siempre todo lo visible (suele ser poco): el usuario puede
  // permitir una foto antigua, que la ventana incremental no vería.
  const fullScan = opts.forceScan || recovering || access === "limited";

  const settings = useSettings.getState();
  const includeVideos = settings.includeVideos;
  const syncedAlbumIds = settings.syncedAlbumIds ?? null;

  // Si syncedAlbumIds es un arreglo vacío, no hay álbumes seleccionados para sincronizar:
  // vaciamos la cola y cancelamos subidas en curso.
  if (Array.isArray(syncedAlbumIds) && syncedAlbumIds.length === 0) {
    cancelQueue();
    await clearQueue();
    setLastScanTs(Date.now());
    kvSet(scanAccessKey(), access);
    useLibraryEvents.getState().emit();
    return { added: 0, skipped: 0 };
  }

  const lastScan = fullScan ? 0 : getLastScanTs();
  const createdAfter = fullScan
    ? undefined
    : opts.incrementalWindowMs
      ? Math.max(0, (lastScan || Date.now()) - opts.incrementalWindowMs)
      : lastScan > 0
        ? Math.max(0, lastScan - SCAN_SAFETY_MARGIN_MS)
        : undefined;

  let added = 0;
  let skipped = 0;
  const allowedAssetIds = new Set<string>();
  const seenInPass = new Set<string>();

  function collectPageAssets(assets: MediaLibrary.Asset[], albumId?: string): EnqueueInput[] {
    const batch: EnqueueInput[] = [];
    for (const a of assets) {
      if (albumId !== undefined) {
        allowedAssetIds.add(a.id);
      }
      if (seenInPass.has(a.id)) continue;
      seenInPass.add(a.id);

      const ext = (a.filename?.split(".").pop() ?? "").toLowerCase();
      if (ext && !(ALLOWED_EXTENSIONS as readonly string[]).includes(ext)) {
        skipped++;
        continue;
      }
      // El nombre (IMG_2026..., Screenshot..., VID_...) conserva la fecha real
      // aunque MediaStore feche el archivo con la fecha de copia/restauración.
      const creationTime = resolveAssetCaptureTime(a);
      batch.push({
        id: a.id,
        uri: a.uri,
        filename: a.filename,
        mediaType: a.mediaType === MediaLibrary.MediaType.video ? "video" : "photo",
        creationTime,
      });
      added++;
    }
    return batch;
  }

  async function scanAlbum(albumId?: string) {
    const mediaTypes = includeVideos
      ? [MediaLibrary.MediaType.photo, MediaLibrary.MediaType.video]
      : [MediaLibrary.MediaType.photo];

    let after: string | undefined;
    do {
      const page = await MediaLibrary.getAssetsAsync({
        first: 200,
        after,
        mediaType: mediaTypes,
        sortBy: [[MediaLibrary.SortBy.creationTime, false]],
        ...(createdAfter !== undefined ? { createdAfter } : {}),
        ...(albumId !== undefined ? { album: albumId } : {}),
      });
      // Una transacción por página: ~200 INSERT OR IGNORE amortizados.
      await enqueueAssetsBatch(collectPageAssets(page.assets, albumId));
      after = page.hasNextPage ? page.endCursor : undefined;
    } while (after);

    // En Android, `createdAfter` filtra por `datetaken > X`. Los archivos sin EXIF
    // (fotos de WhatsApp, capturas, PNG/WebP, descargas) tienen `datetaken IS NULL`
    // en MediaStore y SQL los excluye de `datetaken > X`. Complementamos el escaneo
    // incremental con una pasada acotada por `DATE_MODIFIED DESC`, cortando en cuanto
    // alcanzamos elementos anteriores a `createdAfter` (1 sola página en bibliotecas grandes).
    if (createdAfter !== undefined) {
      const modSortKey =
        MediaLibrary.SortBy?.modificationTime ?? ("modificationTime" as MediaLibrary.SortByValue);
      let modAfter: string | undefined;
      do {
        const page = await MediaLibrary.getAssetsAsync({
          first: 200,
          after: modAfter,
          mediaType: mediaTypes,
          sortBy: [[modSortKey, false]],
          ...(albumId !== undefined ? { album: albumId } : {}),
        });
        if (page.assets.length === 0) break;

        let reachedOlderThanWindow = false;
        const recentAssets: MediaLibrary.Asset[] = [];
        for (const a of page.assets) {
          const rawMod = a.modificationTime ?? 0;
          const modMs = rawMod > 0 ? (rawMod < 1e12 ? rawMod * 1000 : rawMod) : 0;
          if (modMs > 0 && modMs < createdAfter) {
            reachedOlderThanWindow = true;
            break;
          }
          recentAssets.push(a);
        }

        await enqueueAssetsBatch(collectPageAssets(recentAssets, albumId));
        if (reachedOlderThanWindow) break;
        modAfter = page.hasNextPage ? page.endCursor : undefined;
      } while (modAfter);
    }
  }

  if (syncedAlbumIds === null) {
    await scanAlbum();
  } else {
    for (const albId of syncedAlbumIds) {
      await scanAlbum(albId);
    }
    // Si fue un escaneo forzado o completo, depurar los elementos de la cola que no pertenecen
    // a los álbumes seleccionados. Con acceso parcial, no ver un archivo no significa que se
    // haya excluido: solo se retira lo pendiente, y solo si el usuario cambió la selección.
    if (access === "limited") {
      if (opts.forceScan) await pruneQueueExcept(allowedAssetIds, { keepSynced: true });
    } else if (lastScan === 0) {
      await pruneQueueExcept(allowedAssetIds);
    }
  }

  // Los archivos restaurados desde la nube que acaban de entrar a la cola se enlazan con su remoto
  // (si no, salen como "pendientes" con la fecha de hoy).
  const scanUserId = getActiveUserId();
  if (scanUserId) repairRestoredLinks(scanUserId);
  // Lo que agotó sus intentos por no poder leerse merece otra oportunidad.
  if (recovering) await retryFailed();
  setLastScanTs(Date.now());
  // Al final: si el recorrido falla a medias, la recuperación se repite.
  kvSet(scanAccessKey(), access);
  // La biblioteca se re-listó: la galería híbrida refresca sus assets locales.
  useLibraryEvents.getState().emit();
  return { added, skipped };
}

// ---------- Escaneo incremental + watcher en vivo (API documentada) ----------

export interface ScanGalleryOptions {
  pageSize?: number;
  forceFullScan?: boolean;
  onBatchEnqueued?: (enqueuedSoFar: number) => void;
}

export interface ScanGalleryResult {
  scannedAssets: number;
  newlyEnqueued: number;
  latestCreationTime: number;
}

let isScanningIncremental = false;

export async function scanDeviceGalleryIncremental(
  options: ScanGalleryOptions = {},
): Promise<ScanGalleryResult> {
  if (isScanningIncremental) {
    return { scannedAssets: 0, newlyEnqueued: 0, latestCreationTime: 0 };
  }
  isScanningIncremental = true;
  try {
    const pageSize = options.pageSize ?? 200;
    const savedWatermark = options.forceFullScan ? 0 : await getLastScannedCreationTime();
    const createdAfter = savedWatermark > 1000 ? savedWatermark - 1000 : undefined;

    let afterCursor: string | undefined;
    let hasNextPage = true;
    let scannedAssets = 0;
    let newlyEnqueued = 0;
    let maxCreationTimeSeen = savedWatermark;

    while (hasNextPage) {
      const page = await MediaLibrary.getAssetsAsync({
        first: pageSize,
        after: afterCursor,
        createdAfter,
        mediaType: [MediaLibrary.MediaType.photo, MediaLibrary.MediaType.video],
        sortBy: [[MediaLibrary.SortBy.creationTime, true]],
      });

      if (page.assets.length === 0) break;

      const batch: any[] = [];
      for (const asset of page.assets) {
        scannedAssets += 1;
        const creationTimeMs = asset.creationTime || Date.now();
        if (creationTimeMs > maxCreationTimeSeen) maxCreationTimeSeen = creationTimeMs;
        batch.push({
          id: asset.id,
          uri: asset.uri,
          filename: asset.filename || `asset_${asset.id}`,
          mediaType: asset.mediaType === "video" ? "video" : "photo",
          creationTime: resolveAssetCaptureTime(asset),
        });
      }

      await enqueueAssetsBatch(batch as any);
      newlyEnqueued += batch.length;
      options.onBatchEnqueued?.(newlyEnqueued);

      hasNextPage = page.hasNextPage;
      afterCursor = page.endCursor;
    }

    try {
      if (maxCreationTimeSeen > savedWatermark) {
        await setLastScannedCreationTime(maxCreationTimeSeen);
      }
    } catch {
      // noop
    }
    return { scannedAssets, newlyEnqueued, latestCreationTime: maxCreationTimeSeen };
  } finally {
    isScanningIncremental = false;
  }
}

export function startMediaLibraryLiveWatcher(
  onNewAssetsEnqueued: (count: number) => void,
  debounceMs = 1500,
): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const subscription = MediaLibrary.addListener(() => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(async () => {
      try {
        const res = await scanDeviceGalleryIncremental();
        if (res.newlyEnqueued > 0) onNewAssetsEnqueued(res.newlyEnqueued);
      } catch (err) {
        console.warn("[queue/scanner] Error en live watcher:", err);
      }
    }, debounceMs);
  });

  return () => {
    if (timer) clearTimeout(timer);
    subscription.remove();
  };
}
