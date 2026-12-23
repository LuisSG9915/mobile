import * as BackgroundTask from "expo-background-task";
import * as TaskManager from "expo-task-manager";
import { AppRegistry, AppState, Platform } from "react-native";
import { useSettings } from "../lib/store";
import { getQueueOwner, getQueueStats, initializeQueue, isBackupPaused } from "./db";
import {
  cancelNativeBackup,
  finishNativeBackup,
  scheduleNativeBackup,
  subscribeForegroundActions,
} from "./foreground";
import { cancelQueue, type PassOutcome, type ProcessOptions, processQueue } from "./processor";
import { needsRecoveryScan, scanLibrary } from "./scanner";

export const BACKUP_TASK = "photos-backup-sync";
/** Mismo nombre que `BackupWorker.TASK_NAME` en Kotlin. */
export const NATIVE_BACKUP_TASK = "PhotosBackup";

/** Subidas simultáneas en la ventana de background (sesiones del SO). */
const BACKGROUND_CONCURRENCY = 3;

/** iOS concede unos 30 s por tarea. */
const SHORT_WINDOW_MS = 25_000;

/**
 * Una pasada sin interfaz. Headless no hay sesión React: la cola está particionada por usuario, así
 * que se restaura el último dueño guardado por initializeQueue. Sin dueño (nunca hubo sesión o se
 * cerró) no hay nada que procesar — las filas quedan selladas con su user_id.
 */
async function runWindow(opts: {
  windowMs: number;
  scan: boolean;
  process?: Partial<ProcessOptions>;
}): Promise<PassOutcome> {
  const deadlineMs = Date.now() + opts.windowMs;
  const owner = getQueueOwner();
  console.info("[background] task:start " + JSON.stringify({ hasOwner: Boolean(owner) }));
  if (!owner) return "blocked";
  await initializeQueue(owner);
  if (isBackupPaused()) {
    console.info("[background] task:paused");
    return "blocked";
  }
  // Con trabajo pendiente la ventana corta se dedica a subir: escanear primero agotaba el deadline
  // en paginar la biblioteca y pre-hashear.
  if (opts.scan || getQueueStats().pending === 0 || (await needsRecoveryScan())) {
    await scanLibrary();
  }
  const outcome = await processQueue({
    deadlineMs,
    prioritizePhotos: true,
    skipBatchPrehash: true,
    concurrency: BACKGROUND_CONCURRENCY,
    ...opts.process,
  });
  console.info("[background] task:done " + JSON.stringify({ outcome, ...getQueueStats() }));
  return outcome;
}

/**
 * Tarea de Expo: iOS, y Android con un binario anterior a BackupWorker. Debe definirse antes de
 * registrar la tarea (en el arranque del app).
 */
TaskManager.defineTask(BACKUP_TASK, async () => {
  try {
    await runWindow({ windowMs: SHORT_WINDOW_MS, scan: false });
    return BackgroundTask.BackgroundTaskResult.Success;
  } catch (e) {
    console.warn("[background] task:error", e instanceof Error ? e.message : String(e));
    return BackgroundTask.BackgroundTaskResult.Failed;
  }
});

export type NativeWindowData = { runId: string; windowMs: number; scan: boolean };

/** Ventana lanzada por WorkManager (BackupWorker.kt), con o sin la app abierta. */
export async function runNativeWindow(data: NativeWindowData): Promise<void> {
  let outcome: PassOutcome = "waiting";
  let ownsPass = false;
  const unsubscribe = subscribeForegroundActions((action) => {
    // Solo se corta la pasada propia, nunca la que lleva la app abierta.
    if (action === "stop_requested" && ownsPass) cancelQueue();
  });
  try {
    ownsPass = AppState.currentState !== "active";
    outcome = await runWindow({
      windowMs: data.windowMs,
      scan: data.scan,
      process: { resumableWindow: true },
    });
  } catch (e) {
    console.warn("[background] window:error", e instanceof Error ? e.message : String(e));
  } finally {
    unsubscribe();
    // Siempre: sin respuesta, el worker agotaría su ventana esperando.
    await finishNativeBackup(data.runId, outcome);
  }
}

if (Platform.OS === "android") {
  AppRegistry.registerHeadlessTask(NATIVE_BACKUP_TASK, () => runNativeWindow);
}

/** Programa la continuación del respaldo sin la app abierta. Es idempotente. */
export async function registerBackupTask(): Promise<void> {
  if (isBackupPaused()) return;
  if (await scheduleNativeBackup(useSettings.getState().wifiOnly)) {
    // Instalaciones previas conservan registrada la tarea de Expo; al terminar destruye el motor de
    // JS, y con él la ventana de BackupWorker.
    try {
      if (await TaskManager.isTaskRegisteredAsync(BACKUP_TASK)) {
        await BackgroundTask.unregisterTaskAsync(BACKUP_TASK);
      }
    } catch {}
    return;
  }
  try {
    const status = await BackgroundTask.getStatusAsync();
    if (status !== BackgroundTask.BackgroundTaskStatus.Available) return;
    await BackgroundTask.registerTaskAsync(BACKUP_TASK, { minimumInterval: 15 });
  } catch {
    // sin background disponible (simulador, restricciones) — el respaldo sigue en primer plano
  }
}

/** Al pausar o cerrar sesión no debe quedar ninguna ventana programada. */
export async function cancelBackupTask(): Promise<void> {
  await cancelNativeBackup();
}
