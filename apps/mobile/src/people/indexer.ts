import type { TimelineItem } from "@photos/shared";
import * as MediaLibrary from "expo-media-library/legacy";
import { useEffect } from "react";
import { AppState } from "react-native";
import { api } from "../api/client";
import { useLibraryEvents } from "../lib/events";
import { resolveAssetCaptureTime } from "../lib/filename-date";
import { hiddenPrivateAssets } from "../lib/private-media";
import { useSettings } from "../lib/store";
import { getActiveUserId, getQueueItems, kvGet, kvSet } from "../queue/db";
import { getMediaAccess } from "../queue/permissions";
import { isRunning } from "../queue/processor";
import {
  beginPhoto,
  deleteAllFaces,
  forgetAssets,
  getPhotoStates,
  mergeSimilar,
  relocatePhotos,
  savePhoto,
} from "./db";
import { faceEngine } from "./engine";
import { matchPrivateAssets } from "./private-match";
import { usePeople } from "./state";
import type { PhotoInput } from "./types";

const MAX_ATTEMPTS = 3;
/** Fallos seguidos sin causa conocida: no es la foto, es el motor. */
const MAX_CONSECUTIVE_FAILURES = 5;
/** Espera tras abrir la app, para no competir con el arranque ni con el escaneo del respaldo. */
const START_DELAY_MS = 6_000;
/** Pausa entre fotos: mínima en reposo; con una subida en marcha, le cede el procesador. */
const PAUSE_MS = 20;
const PAUSE_WHILE_UPLOADING_MS = 1_500;
/** Cada cuántas fotos se refrescan las pantallas durante una pasada. */
const REFRESH_EVERY = 25;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Hay caras nuevas sin pasar por la unión de grupos; sobrevive a una pasada interrumpida. */
const mergeDueKey = (user: string) => `people_merge_due:${user}`;
const enabledKey = (user: string) => `people_enabled:${user}`;

export function peopleSupported(): boolean {
  return faceEngine !== null;
}

export function isPeopleEnabled(): boolean {
  const user = getActiveUserId();
  return faceEngine !== null && user !== null && kvGet(enabledKey(user)) === "1";
}

/** Invalida la pasada en curso: nada de lo que esté a medias se guarda. */
let generation = 0;
let current: Promise<void> | null = null;

export function stopIndexing(): void {
  generation++;
}

export function enablePeople(): void {
  const user = getActiveUserId();
  if (!user || !faceEngine) return;
  kvSet(enabledKey(user), "1");
  usePeople.getState().emit();
  void indexPeople();
}

/** Desactiva y borra del teléfono todas las caras, huellas y nombres. */
export function disablePeople(): void {
  const user = getActiveUserId();
  if (!user) return;
  stopIndexing();
  kvSet(enabledKey(user), "0");
  deleteAllFaces();
  usePeople.getState().set({ status: "idle", done: 0, total: 0 });
}

/** Una sola pasada a la vez; si ya hay una vigente, se espera a esa. */
export function indexPeople(): Promise<void> {
  if (current) return current;
  const token = generation;
  current = runPass(token)
    .catch((err) => {
      if (token !== generation) return;
      console.warn("[people] pasada interrumpida", err instanceof Error ? err.message : err);
      usePeople.getState().set({ status: "failed" });
    })
    .finally(() => {
      current = null;
      void faceEngine?.release().catch(() => {});
      // Se detuvo y se volvió a activar mientras terminaba la foto en curso.
      if (token !== generation && isPeopleEnabled() && AppState.currentState === "active") {
        void indexPeople();
      }
    });
  return current;
}

type LocalPhoto = PhotoInput & { width: number; height: number };

/** Todas las fotos del teléfono. Lanza si algo falla: una lista a medias borraría caras. */
async function listPhotos(isCurrent: () => boolean): Promise<LocalPhoto[] | null> {
  const out: LocalPhoto[] = [];
  let after: string | undefined;
  do {
    const page = await MediaLibrary.getAssetsAsync({
      first: 1000,
      after,
      mediaType: [MediaLibrary.MediaType.photo],
      sortBy: [[MediaLibrary.SortBy.creationTime, false]],
    });
    if (!isCurrent()) return null;
    for (const a of page.assets) {
      out.push({
        assetId: a.id,
        uri: a.uri,
        albumId: a.albumId ?? null,
        modified: a.modificationTime,
        takenAt: resolveAssetCaptureTime(a),
        width: a.width,
        height: a.height,
      });
    }
    after = page.hasNextPage ? page.endCursor : undefined;
    await sleep(16);
  } while (after);
  return out;
}

async function listPrivate(): Promise<TimelineItem[]> {
  const items: TimelineItem[] = [];
  let cursor: string | undefined;
  do {
    const page = await api.privateMedia({ cursor });
    items.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return items;
}

function errorCode(err: unknown): string | undefined {
  return (err as { code?: string } | null)?.code;
}

async function runPass(token: number): Promise<void> {
  const user = getActiveUserId();
  const engine = faceEngine;
  if (!engine || !user || !isPeopleEnabled()) return;
  const isCurrent = () => token === generation && getActiveUserId() === user;
  const canContinue = () => isCurrent() && AppState.currentState === "active";
  const ui = usePeople.getState();

  const access = await getMediaAccess();
  if (!canContinue()) return;
  if (access === "none") {
    ui.set({ status: "no_access" });
    return;
  }

  // Sin saber qué es privado (también desde la web u otro móvil) no se analiza nada.
  let privateItems: TimelineItem[];
  try {
    privateItems = await listPrivate();
  } catch {
    if (isCurrent()) ui.set({ status: "offline" });
    return;
  }
  const photos = await listPhotos(canContinue);
  if (!photos || !canContinue()) return;

  const queue = new Map(getQueueItems().map((q) => [q.asset_id, q]));
  const excluded = new Set(
    matchPrivateAssets(
      photos.map((p) => ({
        assetId: p.assetId,
        takenAt: p.takenAt,
        width: p.width,
        height: p.height,
        remoteId: queue.get(p.assetId)?.remote_id ?? null,
        sha256: queue.get(p.assetId)?.sha256 ?? null,
      })),
      privateItems,
    ),
  );
  const states = getPhotoStates();
  const present = new Set(photos.map((p) => p.assetId));
  const hidden = hiddenPrivateAssets();
  // Con acceso parcial, lo que falta en la lista puede seguir en el teléfono.
  const gone = [...states.keys()].filter(
    (id) => excluded.has(id) || hidden.has(id) || (access === "all" && !present.has(id)),
  );
  forgetAssets(gone);
  relocatePhotos(
    photos.filter((p) => {
      const state = states.get(p.assetId);
      return state && (state.uri !== p.uri || state.albumId !== p.albumId);
    }),
  );

  const albums = useSettings.getState().syncedAlbumIds;
  const pending = photos.filter((p) => {
    if (excluded.has(p.assetId) || hidden.has(p.assetId)) return false;
    if (albums !== null && !(p.albumId && albums.includes(p.albumId))) return false;
    const state = states.get(p.assetId);
    if (!state || state.modified !== p.modified) return true;
    return !state.done && state.attempts < MAX_ATTEMPTS;
  });

  ui.set({ status: "running", done: 0, total: pending.length });
  if (pending.length > 0) kvSet(mergeDueKey(user), "1");
  let failures: string[] = [];
  for (let i = 0; i < pending.length; i++) {
    if (!canContinue()) {
      if (isCurrent()) ui.set({ status: "idle" });
      return;
    }
    const photo = pending[i];
    // Pudo hacerse privada después de empezar la pasada.
    if (hiddenPrivateAssets().has(photo.assetId)) continue;
    beginPhoto(photo);
    try {
      const analysis = await engine.analyze(photo.uri);
      if (!isCurrent()) return;
      if (hiddenPrivateAssets().has(photo.assetId)) forgetAssets([photo.assetId]);
      else savePhoto(photo, analysis);
      failures = [];
    } catch (err) {
      if (!isCurrent()) return;
      if (errorCode(err) === "ERR_FACE_MISSING") {
        forgetAssets([photo.assetId]);
      } else if (errorCode(err) !== "ERR_FACE_UNSUPPORTED") {
        failures.push(photo.assetId);
        if (failures.length >= MAX_CONSECUTIVE_FAILURES) {
          // No gastar los intentos de fotos sanas por un motor que no arranca.
          forgetAssets(failures);
          throw err;
        }
      }
    }
    ui.set({ done: i + 1 });
    if ((i + 1) % REFRESH_EVERY === 0) ui.emit();
    await sleep(isRunning() ? PAUSE_WHILE_UPLOADING_MS : PAUSE_MS);
  }
  if (kvGet(mergeDueKey(user)) === "1") {
    await mergeSimilar(canContinue, () => sleep(0));
    if (canContinue()) kvSet(mergeDueKey(user), "0");
  }
  if (!isCurrent()) return;
  ui.set({ status: "idle" });
  ui.emit();
}

/** Mantiene Personas al día mientras la app está abierta. */
export function usePeopleIndexer(ready: boolean): void {
  const libTick = useLibraryEvents((s) => s.tick);
  const albums = useSettings((s) => s.syncedAlbumIds);
  // libTick y albums solo relanzan la pasada.
  useEffect(() => {
    if (!ready || !faceEngine) return;
    const timer = setTimeout(() => void indexPeople(), START_DELAY_MS);
    return () => clearTimeout(timer);
  }, [ready, libTick, albums]);
  useEffect(() => {
    if (!ready || !faceEngine) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const sub = AppState.addEventListener("change", (state) => {
      if (timer) clearTimeout(timer);
      timer = state === "active" ? setTimeout(() => void indexPeople(), START_DELAY_MS) : null;
    });
    return () => {
      sub.remove();
      if (timer) clearTimeout(timer);
    };
  }, [ready]);
}
