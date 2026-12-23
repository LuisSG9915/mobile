import * as MediaLibrary from "expo-media-library/legacy";
import * as Network from "expo-network";
import { useEffect } from "react";
import { AppState } from "react-native";
import { useQueueEvents } from "../lib/events";
import { useSettings, useSyncProgress } from "../lib/store";
import { cancelBackupTask, registerBackupTask } from "./background";
import { getLastScanTs, getQueueStats, isBackupPaused, retryFailed, setBackupPaused } from "./db";
import {
  onUploadForegroundTimeout,
  startForegroundUploadService,
  startUploadForeground,
  stopForegroundUploadService,
  stopUploadForeground,
  subscribeForegroundActions,
} from "./foreground";
import { describeUploadNotification } from "./notification-text";
import { cancelQueue, isRunning, processQueue } from "./processor";
import { needsRecoveryScan, scanLibrary } from "./scanner";

export type BackupPassOptions = { forceScan?: boolean; incrementalWindowMs?: number };

/**
 * Mínimo entre escaneos completos de la biblioteca. El scan pagina TODA la
 * biblioteca, así que no puede correr en cada pasada de 60 s: solo al abrir
 * la app / volver a foreground si pasó el intervalo, o a demanda.
 */
const SCAN_MIN_INTERVAL_MS = 15 * 60_000;

/** Subidas simultáneas al minimizar: el SO las continúa con la app suspendida. */
const BACKGROUND_BURST_CONCURRENCY = 3;

/**
 * Escanea la biblioteca (si toca por cadencia o se fuerza) y procesa la cola
 * una vez. processQueue es barato con cola vacía — el throttle es para el scan.
 */
export async function runBackupPass(opts: BackupPassOptions = {}): Promise<void> {
  // Si el respaldo está pausado (por defecto al arrancar, hasta que el usuario
  // configure), no escanear ni procesar: queda en espera de "Reanudar".
  if (isBackupPaused()) return;
  // El escaneo puede tardar minutos en una biblioteca grande y el usuario
  // puede bloquear el móvil mientras tanto. Arrancar el FGS antes (con trabajo
  // ya pendiente) evita que el SO congele la pasada antes de que exista el
  // servicio; processQueue lo reutiliza y lo para al terminar.
  if (getQueueStats().pending > 0 && !isBackupPaused()) startUploadForeground();
  // Si el sistema mata el proceso a mitad de la pasada, WorkManager retoma la cola.
  void registerBackupTask().catch(() => {});
  if (
    opts.forceScan ||
    opts.incrementalWindowMs !== undefined ||
    Date.now() - getLastScanTs() > SCAN_MIN_INTERVAL_MS ||
    // Acaba de recuperarse el acceso completo a las fotos: no esperar a la cadencia.
    (await needsRecoveryScan())
  ) {
    await scanLibrary({
      forceScan: opts.forceScan,
      incrementalWindowMs: opts.incrementalWindowMs,
    });
  }
  useQueueEvents.getState().emit();
  await processQueue();
  useQueueEvents.getState().emit();
}

let wasOffline = false;
let resuming = false;

/**
 * Escucha cambios de conectividad para reanudar la cola automáticamente y
 * reintentar elementos fallidos (status = 'error') cuando se restablece la red.
 * Devuelve una función para limpiar el listener.
 */
export function initNetworkAutoResume(): () => void {
  let disposed = false;
  let subscription: { remove: () => void } | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  void Network.getNetworkStateAsync?.()
    .then((initialState) => {
      if (disposed || !initialState) return;
      wasOffline = !initialState.isConnected || initialState.isInternetReachable === false;
    })
    .catch(() => {});

  const handleStateChange = (state: Network.NetworkState | Network.NetworkStateEvent) => {
    if (disposed) return;
    const isOnline = Boolean(state.isConnected && state.isInternetReachable !== false);

    if (!isOnline) {
      wasOffline = true;
      return;
    }

    if (wasOffline && isOnline) {
      wasOffline = false;
      if (resuming) return;
      if (isBackupPaused()) return;

      const { wifiOnly } = useSettings.getState();
      if (
        wifiOnly &&
        state.type !== Network.NetworkStateType.WIFI &&
        state.type !== Network.NetworkStateType.ETHERNET
      ) {
        return;
      }

      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(async () => {
        debounceTimer = null;
        if (disposed || resuming || isBackupPaused()) return;
        resuming = true;
        try {
          await retryFailed();
          await runBackupPass({ forceScan: false });
        } catch {
          // Fallos transitorios ignorados; el ciclo periódico lo reintentará
        } finally {
          resuming = false;
        }
      }, 1000);
    }
  };

  try {
    if (typeof Network.addNetworkStateListener === "function") {
      subscription = Network.addNetworkStateListener((state) => {
        handleStateChange(state);
      });
    }
  } catch {
    // Si addNetworkStateListener no está disponible en este entorno
  }

  return () => {
    disposed = true;
    if (debounceTimer) clearTimeout(debounceTimer);
    subscription?.remove();
  };
}

/**
 * Mantiene la cola viva mientras la app está en primer plano:
 * al abrir la app, al volver del background y cada 60 s.
 */
export function useBackupRunner(enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let librarySub: { remove: () => void } | null = null;
    let libraryTimer: ReturnType<typeof setTimeout> | null = null;
    // El primer pass se difiere 2 s para no competir con el pintado inicial;
    // el FGS se arranca ya para que bloquear el móvil en ese hueco no congele
    // la cola antes de que exista el servicio.
    if (getQueueStats().pending > 0 && !isBackupPaused()) startUploadForeground();
    const cleanupAutoResume = initNetworkAutoResume();

    /**
     * Android 15+ agotó el cupo de 6 h del FGS `dataSync`. Se suelta la pasada y sigue
     * WorkManager por ventanas; no se pausa el respaldo, que solo reanudaría el usuario.
     */
    const unsubscribeTimeout = onUploadForegroundTimeout(() => {
      stopUploadForeground();
      cancelQueue();
      void registerBackupTask().catch(() => {});
      useQueueEvents.getState().emit();
    });

    const unsubscribePause = subscribeForegroundActions((action) => {
      if (action !== "pause_requested") return;
      stopUploadForeground();
      void cancelBackupTask();
      setBackupPaused(true);
      cancelQueue();
      useQueueEvents.getState().emit();
    });
    // Las pasadas son de mejor esfuerzo: un fallo (scan, red, permisos) no
    // debe propagarse como rechazo no manejado.
    const pass = () => {
      void runBackupPass().catch(() => {});
    };
    // Arranque diferido: deja pintar la primera página del timeline y sus
    // miniaturas antes de competir por CPU/red con el escaneo.
    const startTimer = setTimeout(pass, 2000);

    /**
     * Al minimizar: lanzar ya la ráfaga (sin escanear) para que las sesiones
     * BACKGROUND del SO sigan subiendo aunque el hilo JS quede suspendido.
     */
    const startBackgroundBurst = () => {
      try {
        if (isBackupPaused()) return;
        if (getQueueStats().pending <= 0) return;
        void processQueue({
          prioritizePhotos: true,
          skipBatchPrehash: true,
          concurrency: BACKGROUND_BURST_CONCURRENCY,
        }).catch(() => {});
        void registerBackupTask().catch(() => {});
      } catch {
        // Sin cola disponible: el runner periódico lo reintenta.
      }
    };

    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active") {
        // Si la subida seguía viva al volver (p. ej. el FGS falló al
        // backgroundear), se recupera el primer plano del SO ahora que sí se
        // permite iniciarlo.
        if (isRunning()) startUploadForeground();
        pass();
      } else if (s === "background") {
        startBackgroundBurst();
      }
    });
    const interval = setInterval(() => {
      if (AppState.currentState === "active") pass();
    }, 60_000);

    // Foto nueva en el carrete: micro-escaneo incremental con debounce.
    void (async () => {
      try {
        const perm = await MediaLibrary.getPermissionsAsync(false, ["photo", "video"]);
        if (!perm.granted || disposed) return;
        librarySub = MediaLibrary.addListener(() => {
          if (disposed) return;
          if (libraryTimer) clearTimeout(libraryTimer);
          libraryTimer = setTimeout(() => {
            libraryTimer = null;
            void runBackupPass({ incrementalWindowMs: 60_000 }).catch(() => {});
          }, 2500);
        });
      } catch {
        // Sin permisos o listener no disponible: queda el escaneo periódico.
      }
    })();

    return () => {
      disposed = true;
      clearTimeout(startTimer);
      sub.remove();
      clearInterval(interval);
      if (libraryTimer) clearTimeout(libraryTimer);
      librarySub?.remove();
      unsubscribeTimeout();
      unsubscribePause();
      cleanupAutoResume();
    };
  }, [enabled]);
}

// ---------- API ampliada (compatibilidad con el ciclo de subida documentado) ----------

let currentAbortController: AbortController | null = null;
let isPausedByUser = false;
let unsubscribeForeground: (() => void) | null = null;

export function pauseQueueRunner(): void {
  isPausedByUser = true;
  currentAbortController?.abort();
  currentAbortController = null;
  void stopForegroundUploadService();
  try {
    // emitir progreso si está disponible
  } catch {
    // noop
  }
}

export function resumeQueueRunner(): void {
  if (!isPausedByUser) return;
  isPausedByUser = false;
  void runUploadQueue();
}

export async function runUploadQueue(): Promise<void> {
  if (isPausedByUser) return;

  unsubscribeForeground?.();
  unsubscribeForeground = subscribeForegroundActions((action) => {
    if (action === "pause_requested") {
      pauseQueueRunner();
    } else if (action === "timeout_reached") {
      currentAbortController?.abort();
      currentAbortController = null;
      void stopForegroundUploadService();
    }
  });

  try {
    const pending = getQueueStats().pending;
    if (pending <= 0) return;

    const text = describeUploadNotification(useSyncProgress.getState());
    await startForegroundUploadService(text.title, text.body);

    await processQueue();
  } finally {
    currentAbortController = null;
    unsubscribeForeground?.();
    unsubscribeForeground = null;
    await stopForegroundUploadService();
  }
}
