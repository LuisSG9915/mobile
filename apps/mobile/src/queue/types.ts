/**
 * Tipos compartidos de la cola de respaldo. Los importan db.ts (SQLite nativo)
 * y db.web.ts (IndexedDB), que los re-exportan para no romper a los callers.
 */
export type QueueState =
  | "queued"
  | "hashing"
  | "thumbnailing"
  | "init"
  | "uploading_thumb"
  | "uploading_original"
  | "completing"
  | "done"
  | "duplicate"
  | "failed";

export type QueueItem = {
  asset_id: string;
  /** Solo nativo: dueño de la fila (la web proyecta sin este campo). */
  user_id?: string | null;
  uri: string;
  filename: string | null;
  media_type: "photo" | "video";
  created_at: number; // ms, fecha de captura del asset
  state: QueueState;
  sha256: string | null;
  remote_id: string | null;
  attempts: number;
  last_error: string | null;
  bytes_total: number;
  bytes_sent: number;
  updated_at: number;
  upload_id?: string | null;
  parts?: string | null;
  upload_lease?: string | null;
  last_request_id?: string | null;
};

export type QueueStats = { total: number; done: number; pending: number; failed: number };

/** Opciones para el escaneo de biblioteca. */
export type ScanOptions = { forceScan?: boolean; incrementalWindowMs?: number };

/** Resultado del scan de biblioteca: encolados + omitidos por formato. */
export type ScanResult = { added: number; skipped: number };

export type SyncProgressStatus = "idle" | "syncing" | "completed" | "paused" | "error";

/**
 * Proyección agregada de la cola para el anillo de sincronización del avatar
 * y la barra de progreso de Respaldo. Se recalcula con cada tick de la cola.
 */
export type SyncProgressState = {
  bytesUploaded: number;
  totalBytes: number;
  filesTotal: number;
  filesRemaining: number;
  filesFailed: number;
  currentFileName: string;
  /** Estado del item en curso (hashing, uploading_original…); null si no hay. */
  currentPhase: QueueState | null;
  /** Ventana móvil de la velocidad real de subida, en bytes por segundo. */
  bytesPerSecond: number;
  /** Segundos estimados para terminar; `null` si aún no hay velocidad medida. */
  etaSeconds: number | null;
  status: SyncProgressStatus;
};

/** Fragmento del mensaje del API (413) cuando se agota la cuota; identifica ítems fallidos por cuota. */
export const QUOTA_ERROR_MARKER = "cuota de almacenamiento";
