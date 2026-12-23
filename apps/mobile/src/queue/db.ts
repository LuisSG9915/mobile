import * as SQLite from "expo-sqlite";
import { QUOTA_ERROR_MARKER, type QueueItem, type QueueState, type QueueStats } from "./types";

export type { QueueItem, QueueState, QueueStats } from "./types";

const DDL = `
CREATE TABLE IF NOT EXISTS queue (
  user_id TEXT,
  asset_id TEXT NOT NULL,
  uri TEXT NOT NULL,
  filename TEXT,
  media_type TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued',
  sha256 TEXT,
  remote_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  bytes_total INTEGER NOT NULL DEFAULT 0,
  bytes_sent INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  upload_id TEXT,
  parts TEXT,
  PRIMARY KEY (user_id, asset_id)
);
CREATE INDEX IF NOT EXISTS queue_state ON queue(user_id, state, updated_at);
CREATE INDEX IF NOT EXISTS queue_user_remote ON queue(user_id, remote_id);
CREATE INDEX IF NOT EXISTS queue_user_sha ON queue(user_id, sha256);

CREATE TABLE IF NOT EXISTS kv (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS queue_sync_meta (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

let dbInstance: SQLite.SQLiteDatabase | null = null;

/**
 * Usuario dueño de las filas visibles de la cola. Lo fija initializeQueue con
 * la sesión activa; null = sin usuario (pre-login o tests) — los getters solo
 * ven filas sin dueño en ese caso.
 */
let activeUserId: string | null = null;

/**
 * Migración a PK compuesta (user_id, asset_id): los ids de MediaLibrary son
 * globales del dispositivo, así que dos cuentas en el mismo teléfono pueden
 * producir el mismo asset_id — sin user_id en la clave una cuenta taparía la
 * cola de la otra. Las filas heredadas quedan con user_id NULL hasta que
 * initializeQueue las adopte.
 */
function migrateToUserScope(db: SQLite.SQLiteDatabase): void {
  const cols = db.getAllSync<{ name: string }>("PRAGMA table_info(queue)");
  if (cols.some((c) => c.name === "user_id")) return;
  db.execSync(`
    ALTER TABLE queue RENAME TO queue_old;
    CREATE TABLE queue (
      user_id TEXT,
      asset_id TEXT NOT NULL,
      uri TEXT NOT NULL,
      filename TEXT,
      media_type TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued',
      sha256 TEXT,
      remote_id TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      bytes_total INTEGER NOT NULL DEFAULT 0,
      bytes_sent INTEGER NOT NULL DEFAULT 0,
      next_retry_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, asset_id)
    );
    INSERT OR IGNORE INTO queue
      (user_id, asset_id, uri, filename, media_type, created_at, state, sha256,
       remote_id, attempts, last_error, bytes_total, bytes_sent, next_retry_at, updated_at)
      SELECT NULL, asset_id, uri, filename, media_type, created_at, state, sha256,
             remote_id, attempts, last_error, bytes_total, bytes_sent, next_retry_at, updated_at
      FROM queue_old;
    DROP TABLE queue_old;
    CREATE INDEX queue_state ON queue(user_id, state, updated_at);
  `);
}

function migrateMultipartColumns(db: SQLite.SQLiteDatabase): void {
  const cols = db.getAllSync<{ name: string }>("PRAGMA table_info(queue)");
  if (!cols.some((c) => c.name === "upload_id")) {
    db.execSync("ALTER TABLE queue ADD COLUMN upload_id TEXT;");
  }
  if (!cols.some((c) => c.name === "parts")) {
    db.execSync("ALTER TABLE queue ADD COLUMN parts TEXT;");
  }
}

function migrateLeaseColumns(db: SQLite.SQLiteDatabase): void {
  const cols = db.getAllSync<{ name: string }>("PRAGMA table_info(queue)");
  if (!cols.some((c) => c.name === "upload_lease")) {
    db.execSync("ALTER TABLE queue ADD COLUMN upload_lease TEXT;");
  }
  if (!cols.some((c) => c.name === "last_request_id")) {
    db.execSync("ALTER TABLE queue ADD COLUMN last_request_id TEXT;");
  }
}

function migratePerformanceIndices(db: SQLite.SQLiteDatabase): void {
  db.execSync(`
    CREATE INDEX IF NOT EXISTS queue_user_remote ON queue(user_id, remote_id);
    CREATE INDEX IF NOT EXISTS queue_user_sha ON queue(user_id, sha256);
  `);
}

export function getQueueDb(): SQLite.SQLiteDatabase {
  if (!dbInstance) {
    dbInstance = SQLite.openDatabaseSync("photos_queue.db");
    dbInstance.execSync(DDL);
    migrateToUserScope(dbInstance);
    migrateMultipartColumns(dbInstance);
    migrateLeaseColumns(dbInstance);
    migratePerformanceIndices(dbInstance);
  }
  return dbInstance;
}

/**
 * Último usuario con sesión en este dispositivo. Lo lee la tarea en segundo
 * plano (headless, sin React ni sesión cargada) para reabrir la cola con su
 * dueño; se limpia al cerrar la cola (logout o sesión perdida), porque sin
 * sesión las subidas fallarían con 401 consumiendo reintentos.
 */
const OWNER_KEY = "queue.owner";

/**
 * Fija el usuario activo de la cola y adopta las filas sin dueño (heredadas
 * de antes del scoping o encoladas sin sesión). El dispositivo es monousuario
 * en la práctica: quien inicia sesión primero tras la migración se queda con
 * los pendientes previos. Las filas de OTROS usuarios no se tocan — quedan
 * inertes y retoman si ese usuario vuelve a entrar.
 *
 * UPDATE OR IGNORE: si dos filas NULL compartieran asset_id (imposible en la
 * práctica — asset_id era PK única antes del scoping), la conflictiva queda
 * NULL en vez de abortar la inicialización.
 */
export function getActiveUserId(): string | null {
  return activeUserId;
}

export async function initializeQueue(userId: string): Promise<void> {
  activeUserId = userId;
  const db = getQueueDb();
  db.runSync("UPDATE OR IGNORE queue SET user_id = ? WHERE user_id IS NULL", [userId]);
  kvSet(OWNER_KEY, userId);
}

/** Usuario al que pertenece la cola, para el contexto headless. */
export function getQueueOwner(): string | null {
  return kvGet(OWNER_KEY);
}

export async function closeQueue(): Promise<void> {
  activeUserId = null;
  try {
    getQueueDb().runSync("DELETE FROM kv WHERE k = ?", [OWNER_KEY]);
  } catch {}
}

export function kvGet(key: string): string | null {
  const row = getQueueDb().getFirstSync<{ v: string }>("SELECT v FROM kv WHERE k = ?", [key]);
  return row?.v ?? null;
}

export function kvSet(key: string, value: string): void {
  getQueueDb().runSync("INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)", [key, value]);
}

const PAUSE_KEY = "backup.paused";
const CONFIGURED_KEY = "backup.configured";

/**
 * Pausa persistente del respaldo: vive en `kv`, así que sobrevive a reinicios
 * de la app. Nunca se limpia sola — solo "Reanudar" la quita (no auto-resume).
 * Es a nivel dispositivo, no por usuario.
 *
 * Por defecto (sin preferencia guardada) queda PAUSADO, para que el usuario
 * configure primero qué sincronizar.
 */
export function isBackupPaused(): boolean {
  const v = kvGet(PAUSE_KEY);
  if (v === null) return true;
  return v === "1";
}

export function setBackupPaused(paused: boolean): void {
  kvSet(PAUSE_KEY, paused ? "1" : "0");
  // Reanudar por primera vez cuenta como configuración completada.
  if (!paused) setBackupConfigured(true);
}

/**
 * Indica si el usuario ya configuró el respaldo (eligio álbumes o reanudó).
 * Migración suave: si no hay flag, se infiere de señales legacy (preferencia
 * de álbumes/pausa guardada o cola con items) para no molestar a usuarios
 * existentes.
 */
export function isBackupConfigured(): boolean {
  const v = kvGet(CONFIGURED_KEY);
  if (v !== null) return v === "1";
  const legacy = kvGet("synced_album_ids") !== null || kvGet(PAUSE_KEY) !== null;
  let hasItems = false;
  try {
    hasItems = getQueueStats().total > 0;
  } catch {
    hasItems = false;
  }
  const configured = legacy || hasItems;
  kvSet(CONFIGURED_KEY, configured ? "1" : "0");
  return configured;
}

export function setBackupConfigured(configured: boolean): void {
  kvSet(CONFIGURED_KEY, configured ? "1" : "0");
}

const EMAIL_VERIFICATION_KEY = "backup.needs_email_verification";

/**
 * El servidor rechazó la subida con 403 `email_unverified`: la UI debe ofrecer
 * reenviar la verificación. Se limpia al reanudar el respaldo con éxito.
 */
export function setNeedsEmailVerification(needed: boolean): void {
  kvSet(EMAIL_VERIFICATION_KEY, needed ? "1" : "0");
}

export function needsEmailVerification(): boolean {
  return kvGet(EMAIL_VERIFICATION_KEY) === "1";
}

/**
 * Marca de tiempo del último escaneo completo, POR USUARIO: si A escaneó hace
 * un minuto y entra B, su primer escaneo no debe quedar suprimido por el
 * throttle (los assets del dispositivo aún no están en la cola de B).
 */
export function getLastScanTs(): number {
  return Number(kvGet(`last_scan_ts:${activeUserId ?? "anon"}`) ?? "0");
}

export function setLastScanTs(ts: number): void {
  kvSet(`last_scan_ts:${activeUserId ?? "anon"}`, String(ts));
}

export type EnqueueInput = {
  id: string;
  uri: string;
  filename?: string | null;
  mediaType: "photo" | "video";
  creationTime: number;
};

// Un re-escaneo corrige fechas calculadas con reglas anteriores (p. ej. mtime/copia → hoy)
// también en lo ya subido (`done`), sin tocar `duplicate` (los restaurados guardan el takenAt
// del manifiesto).
const INSERT_ASSET = `INSERT INTO queue
   (user_id, asset_id, uri, filename, media_type, created_at, state, updated_at)
   VALUES (?, ?, ?, ?, ?, ?, 'queued', ?)
   ON CONFLICT(user_id, asset_id) DO UPDATE SET created_at = excluded.created_at
   WHERE queue.state IN ('queued', 'failed', 'done') AND queue.created_at != excluded.created_at`;

export async function enqueueAsset(
  asset: EnqueueInput,
  // Solo web lo usa (persistir el File en IndexedDB); firma unificada.
  _file?: File,
): Promise<void> {
  getQueueDb().runSync(INSERT_ASSET, [
    activeUserId,
    asset.id,
    asset.uri,
    asset.filename ?? null,
    asset.mediaType,
    asset.creationTime,
    Date.now(),
  ]);
}

/**
 * Variante por lote para el scanner: una sola transacción para toda la página
 * en vez de un INSERT awaited por asset.
 */
export async function enqueueAssetsBatch(assets: EnqueueInput[]): Promise<void> {
  if (!assets.length) return;
  const db = getQueueDb();
  const now = Date.now();
  db.withTransactionSync(() => {
    for (const asset of assets) {
      db.runSync(INSERT_ASSET, [
        activeUserId,
        asset.id,
        asset.uri,
        asset.filename ?? null,
        asset.mediaType,
        asset.creationTime,
        now,
      ]);
    }
  });
}

/**
 * Registra como ya respaldado ('duplicate') un archivo restaurado desde la nube: así el escáner
 * no lo trata como foto nueva ni lo sube de nuevo, y la galería lo muestra con su fecha original
 * (`createdAt` = takenAt del manifiesto) en vez de la fecha de modificación (hoy).
 */
export function registerRestoredAsset(a: {
  assetId: string;
  uri: string;
  filename: string | null;
  mediaType: "photo" | "video";
  takenAt: number;
  sha256: string;
  remoteId: string;
}): void {
  getQueueDb().runSync(
    `INSERT OR REPLACE INTO queue
       (user_id, asset_id, uri, filename, media_type, created_at, state, sha256, remote_id, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'duplicate', ?, ?, ?)`,
    [
      activeUserId,
      a.assetId,
      a.uri,
      a.filename,
      a.mediaType,
      a.takenAt,
      a.sha256,
      a.remoteId,
      Date.now(),
    ],
  );
}

/**
 * Repara archivos restaurados que el escáner ya había encolado como nuevos: los enlaza por nombre
 * (`restore-<sha16>.*`) con su remoto. Devuelve cuántas filas cambió.
 */
export function linkRestoredByFilename(
  items: { sha256: string; remoteId: string; takenAt: number; filenameLike: string }[],
): number {
  const db = getQueueDb();
  let changed = 0;
  db.withTransactionSync(() => {
    for (const i of items) {
      const r = db.runSync(
        `UPDATE queue SET state = 'duplicate', sha256 = ?, remote_id = ?, created_at = ?, updated_at = ?
         WHERE user_id IS ? AND filename LIKE ? AND (state != 'duplicate' OR remote_id IS NOT ? OR created_at != ?)`,
        [
          i.sha256,
          i.remoteId,
          i.takenAt,
          Date.now(),
          activeUserId,
          i.filenameLike,
          i.remoteId,
          i.takenAt,
        ],
      );
      changed += r.changes;
    }
  });
  return changed;
}

export async function setState(
  assetId: string,
  state: QueueState,
  extra: Partial<
    Pick<
      QueueItem,
      | "sha256"
      | "remote_id"
      | "last_error"
      | "bytes_total"
      | "bytes_sent"
      | "upload_id"
      | "parts"
      | "upload_lease"
      | "last_request_id"
    >
  > = {},
): Promise<void> {
  const db = getQueueDb();
  db.runSync(
    `UPDATE queue SET state = ?, sha256 = coalesce(?, sha256), remote_id = coalesce(?, remote_id),
       last_error = ?, bytes_total = coalesce(?, bytes_total), bytes_sent = coalesce(?, bytes_sent),
       upload_id = coalesce(?, upload_id), parts = coalesce(?, parts),
       upload_lease = coalesce(?, upload_lease), last_request_id = coalesce(?, last_request_id),
       updated_at = ?
     WHERE asset_id = ? AND user_id IS ?`,
    [
      state,
      extra.sha256 ?? null,
      extra.remote_id ?? null,
      extra.last_error ?? null,
      extra.bytes_total ?? null,
      extra.bytes_sent ?? null,
      extra.upload_id ?? null,
      extra.parts ?? null,
      extra.upload_lease ?? null,
      extra.last_request_id ?? null,
      Date.now(),
      assetId,
      activeUserId,
    ],
  );
}

/**
 * Descarta el journal multipart de un asset (sesión + partes ya subidas).
 *
 * `setState` usa `coalesce`, así que no puede vaciar `upload_id`/`parts`: sin
 * esto, una MPU muerta (R2 aborta las incompletas a los 7 días por lifecycle, u
 * otro dispositivo la cierra) se reintentaría para siempre con etags que ya no
 * existen y el archivo nunca terminaría de subir.
 */
export async function clearMultipartState(assetId: string): Promise<void> {
  const db = getQueueDb();
  db.runSync(
    `UPDATE queue SET upload_id = NULL, parts = NULL, bytes_sent = 0, updated_at = ?
     WHERE asset_id = ? AND user_id IS ?`,
    [Date.now(), assetId, activeUserId],
  );
}

/**
 * Estado terminal en una sola operación. En web además borra el blob del
 * asset en la misma transacción; en nativo equivale a setState.
 */
export async function finishItem(
  assetId: string,
  state: "done" | "duplicate",
  extra: Partial<
    Pick<QueueItem, "sha256" | "remote_id" | "last_error" | "bytes_total" | "bytes_sent">
  > = {},
): Promise<void> {
  await setState(assetId, state, extra);
}

export async function bumpAttempt(assetId: string): Promise<void> {
  getQueueDb().runSync(
    "UPDATE queue SET attempts = attempts + 1 WHERE asset_id = ? AND user_id IS ?",
    [assetId, activeUserId],
  );
}

export async function setNextRetryAt(assetId: string, at: number): Promise<void> {
  getQueueDb().runSync("UPDATE queue SET next_retry_at = ? WHERE asset_id = ? AND user_id IS ?", [
    at,
    assetId,
    activeUserId,
  ]);
}

export function getNextPending(
  opts: { prioritizePhotos?: boolean; excludeAssetId?: string; excludeAssetIds?: string[] } = {},
): QueueItem | null {
  const order = opts.prioritizePhotos
    ? "CASE WHEN media_type = 'photo' THEN 0 ELSE 1 END, created_at ASC"
    : "created_at ASC";
  const params: (string | number | null)[] = [activeUserId, Date.now()];
  let exclude = "";
  if (opts.excludeAssetId) {
    exclude = "AND asset_id != ?";
    params.push(opts.excludeAssetId);
  }
  if (opts.excludeAssetIds?.length) {
    exclude += ` AND asset_id NOT IN (${opts.excludeAssetIds.map(() => "?").join(",")})`;
    params.push(...opts.excludeAssetIds);
  }
  return (
    getQueueDb().getFirstSync<QueueItem>(
      `SELECT * FROM queue
       WHERE user_id IS ?
         AND state IN ('queued','hashing','thumbnailing','init','uploading_thumb','uploading_original','completing')
         AND next_retry_at <= ?
         ${exclude}
       ORDER BY ${order} LIMIT 1`,
      params,
    ) ?? null
  );
}

/** Items en `queued` con sha conocido (reintentos/pre-hasheados) para dedup por lote. */
export function getQueuedWithSha(limit = 10): QueueItem[] {
  return getQueueDb().getAllSync<QueueItem>(
    `SELECT * FROM queue
     WHERE user_id IS ? AND state = 'queued' AND sha256 IS NOT NULL
     ORDER BY created_at ASC LIMIT ?`,
    [activeUserId, limit],
  );
}

/** Items en `queued` sin sha para el pre-hasheo por lotes. */
export function getQueuedWithoutHash(limit = 8): QueueItem[] {
  return getQueueDb().getAllSync<QueueItem>(
    `SELECT * FROM queue
     WHERE user_id IS ? AND state = 'queued' AND sha256 IS NULL AND next_retry_at <= ?
     ORDER BY CASE WHEN media_type = 'photo' THEN 0 ELSE 1 END, created_at ASC LIMIT ?`,
    [activeUserId, Date.now(), limit],
  );
}

/** Guarda el sha256 precalculado sin cambiar el estado de la fila. */
export async function setItemHash(
  assetId: string,
  sha256: string,
  bytesTotal: number,
): Promise<void> {
  getQueueDb().runSync(
    "UPDATE queue SET sha256 = ?, bytes_total = ?, updated_at = ? WHERE asset_id = ? AND user_id IS ?",
    [sha256, bytesTotal, Date.now(), assetId, activeUserId],
  );
}

export function getPendingItems(limit = 100): QueueItem[] {
  return getQueueDb().getAllSync<QueueItem>(
    `SELECT * FROM queue WHERE user_id IS ? AND state NOT IN ('done','duplicate')
     ORDER BY created_at DESC LIMIT ?`,
    [activeUserId, limit],
  );
}

/** Todos los items de la cola (incluye done/duplicate) para la galería híbrida. */
export function getQueueItems(limit = 20_000, offset = 0): QueueItem[] {
  if (offset > 0) {
    return getQueueDb().getAllSync<QueueItem>(
      "SELECT * FROM queue WHERE user_id IS ? ORDER BY created_at DESC LIMIT ? OFFSET ?",
      [activeUserId, limit, offset],
    );
  }
  return getQueueDb().getAllSync<QueueItem>(
    "SELECT * FROM queue WHERE user_id IS ? ORDER BY created_at DESC LIMIT ?",
    [activeUserId, limit],
  );
}

/**
 * El item actualmente en proceso, si hay alguno. Separado de getQueueItems:
 * con colas de decenas de miles de filas, el item en curso puede quedar fuera
 * de la ventana de 2000 usada para la proyección agregada.
 */
export function getActiveItem(): QueueItem | null {
  return getQueueDb().getFirstSync<QueueItem>(
    `SELECT * FROM queue WHERE user_id IS ?
     AND state IN ('hashing','thumbnailing','init','uploading_thumb','uploading_original','completing')
     ORDER BY updated_at DESC LIMIT 1`,
    [activeUserId],
  );
}

export function getFailed(limit = 50): QueueItem[] {
  return getQueueDb().getAllSync<QueueItem>(
    "SELECT * FROM queue WHERE user_id IS ? AND state = 'failed' ORDER BY updated_at DESC LIMIT ?",
    [activeUserId, limit],
  );
}

/** ¿Hay ítems fallidos porque el almacenamiento está lleno? */
export function hasQuotaFailure(): boolean {
  const row = getQueueDb().getFirstSync<{ n: number }>(
    "SELECT COUNT(*) AS n FROM queue WHERE user_id IS ? AND state = 'failed' AND last_error LIKE ?",
    [activeUserId, `%${QUOTA_ERROR_MARKER}%`],
  );
  return (row?.n ?? 0) > 0;
}

export async function retryFailed(): Promise<void> {
  getQueueDb().runSync(
    `UPDATE queue SET state = 'queued', attempts = 0, last_error = NULL, bytes_sent = 0,
       next_retry_at = 0 WHERE user_id IS ? AND state = 'failed'`,
    [activeUserId],
  );
}

/**
 * Misma API que db.web.ts: tras un cierre a mitad de item, los estados
 * transitorios vuelven a 'queued' (conservando attempts/next_retry_at/
 * sha256/remote_id). En web lo exige la recarga de pestaña; en nativo cubre
 * un posible kill de la app a mitad de subida.
 */
export async function recoverInterrupted(): Promise<void> {
  getQueueDb().runSync(
    `UPDATE queue SET state = 'queued', bytes_sent = 0, updated_at = ?
     WHERE user_id IS ? AND state IN ('hashing','thumbnailing','init','uploading_thumb','uploading_original','completing')`,
    [Date.now(), activeUserId],
  );
}

/** Comprueba si existe copia local enlazada a un ID remoto mediante el índice de SQLite. */
export function hasLocalCopySync(remoteId: string): boolean {
  const row = getQueueDb().getFirstSync<{ asset_id: string }>(
    "SELECT asset_id FROM queue WHERE user_id IS ? AND remote_id = ? AND state IN ('done','duplicate') LIMIT 1",
    [activeUserId, remoteId],
  );
  return Boolean(row);
}

/** Devuelve el asset_id local de un elemento remoto respaldado o null. */
export function getLocalAssetIdByRemoteId(remoteId: string): string | null {
  const row = getQueueDb().getFirstSync<{ asset_id: string }>(
    "SELECT asset_id FROM queue WHERE user_id IS ? AND remote_id = ? AND state IN ('done','duplicate') LIMIT 1",
    [activeUserId, remoteId],
  );
  return row?.asset_id ?? null;
}

/** Mapea una lista de remote_ids a sus asset_ids locales correspondientes. */
export function getLocalAssetIdsByRemoteIds(remoteIds: string[]): Map<string, string> {
  const map = new Map<string, string>();
  if (!remoteIds.length) return map;
  const db = getQueueDb();
  const CHUNK_SIZE = 100;
  for (let i = 0; i < remoteIds.length; i += CHUNK_SIZE) {
    const chunk = remoteIds.slice(i, i + CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(",");
    const rows = db.getAllSync<{ asset_id: string; remote_id: string }>(
      `SELECT asset_id, remote_id FROM queue WHERE user_id IS ? AND remote_id IN (${placeholders}) AND state IN ('done','duplicate')`,
      [activeUserId, ...chunk],
    );
    for (const r of rows) {
      if (r.remote_id && r.asset_id) map.set(r.remote_id, r.asset_id);
    }
  }
  return map;
}

/** Todas las copias locales de esos remotos: una misma foto puede estar en varios álbumes. */
export function getAllLocalCopies(remoteIds: string[]): string[] {
  if (!remoteIds.length) return [];
  return getQueueDb()
    .getAllSync<{ asset_id: string }>(
      "SELECT asset_id FROM queue WHERE user_id IS ? AND remote_id IN (SELECT value FROM json_each(?)) AND state IN ('done','duplicate')",
      [activeUserId, JSON.stringify(remoteIds)],
    )
    .map((r) => r.asset_id);
}

/** Id remoto de cada archivo local ya respaldado. */
export function getRemoteIdsByAssetIds(assetIds: string[]): Map<string, string> {
  if (!assetIds.length) return new Map();
  const rows = getQueueDb().getAllSync<{ asset_id: string; remote_id: string }>(
    "SELECT asset_id, remote_id FROM queue WHERE user_id IS ? AND asset_id IN (SELECT value FROM json_each(?)) AND remote_id IS NOT NULL AND state IN ('done','duplicate')",
    [activeUserId, JSON.stringify(assetIds)],
  );
  return new Map(rows.map((r) => [r.asset_id, r.remote_id]));
}

/** En nativo los getters leen SQLite en vivo: refrescar no hace falta. */
export async function refreshProjection(): Promise<void> {}

export type RemoteMatch = { assetId: string; remoteId: string; sha256: string };

/**
 * Tras reinstalar, las filas `queued` sin sha ni remote_id que ya existen en
 * la nube se marcan `duplicate` en una sola transacción. Evita re-hashear y
 * re-subir fotos que ya estaban respaldadas antes de desinstalar.
 */
export async function reconcileQueueWithRemote(matches: RemoteMatch[]): Promise<number> {
  if (!matches.length) return 0;
  const db = getQueueDb();
  const now = Date.now();
  let updated = 0;
  db.withTransactionSync(() => {
    for (const match of matches) {
      const res = db.runSync(
        `UPDATE queue SET state = 'duplicate', remote_id = ?, sha256 = ?,
           bytes_sent = bytes_total, updated_at = ?
         WHERE user_id IS ? AND asset_id = ? AND state = 'queued'`,
        [match.remoteId, match.sha256, now, activeUserId, match.assetId],
      );
      updated += res.changes;
    }
  });
  return updated;
}

export function getQueueStats(): QueueStats {
  const row = getQueueDb().getFirstSync<QueueStats>(
    `SELECT count(*) AS total,
       sum(CASE WHEN state IN ('done','duplicate') THEN 1 ELSE 0 END) AS done,
       sum(CASE WHEN state NOT IN ('done','duplicate','failed') THEN 1 ELSE 0 END) AS pending,
       sum(CASE WHEN state = 'failed' THEN 1 ELSE 0 END) AS failed
     FROM queue WHERE user_id IS ?`,
    [activeUserId],
  );
  return row ?? { total: 0, done: 0, pending: 0, failed: 0 };
}

/**
 * Elimina items de la cola por asset_id. Usado al liberar espacio local
 * para que no sigan figurando como copias locales ni como pendientes de liberar.
 */
export async function removeQueueItems(assetIds: string[]): Promise<void> {
  if (!assetIds.length) return;
  const db = getQueueDb();
  db.withTransactionSync(() => {
    for (const id of assetIds) {
      db.runSync("DELETE FROM queue WHERE user_id IS ? AND asset_id = ?", [activeUserId, id]);
    }
  });
}

/**
 * Poda los elementos de la cola que no pertenezcan al conjunto de asset_ids permitidos.
 * Se utiliza al cambiar la selección de álbumes sincronizados para que la cola
 * no conserve fotos de álbumes excluidos.
 */
export async function pruneQueueExcept(
  allowedAssetIds: Set<string>,
  opts: { keepSynced?: boolean } = {},
): Promise<void> {
  const db = getQueueDb();
  const all = db.getAllSync<{ asset_id: string; state: QueueState }>(
    "SELECT asset_id, state FROM queue WHERE user_id IS ?",
    [activeUserId],
  );
  // keepSynced: conserva el enlace local↔nube de lo ya respaldado aunque no se haya visto.
  const toDelete = all
    .filter(
      (row) =>
        !allowedAssetIds.has(row.asset_id) &&
        !(opts.keepSynced && (row.state === "done" || row.state === "duplicate")),
    )
    .map((r) => r.asset_id);
  if (toDelete.length > 0) {
    db.withTransactionSync(() => {
      for (const id of toDelete) {
        db.runSync("DELETE FROM queue WHERE user_id IS ? AND asset_id = ?", [activeUserId, id]);
      }
    });
  }
}

/**
 * Elimina todos los elementos de la cola para el usuario activo.
 * Usado cuando syncedAlbumIds es vacío (ningún álbum seleccionado).
 */
export async function clearQueue(): Promise<void> {
  getQueueDb().runSync("DELETE FROM queue WHERE user_id IS ?", [activeUserId]);
}

const LAST_SCANNED_KEY = "last_scanned_creation_time";

export async function getLastScannedCreationTime(): Promise<number> {
  const db = getQueueDb();
  const row = db.getFirstSync<{ value: string }>(
    `SELECT value FROM queue_sync_meta WHERE key = ?`,
    [LAST_SCANNED_KEY],
  );
  const parsed = row ? Number(row.value) : 0;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export async function setLastScannedCreationTime(timestampMs: number): Promise<void> {
  const db = getQueueDb();
  db.runSync(
    `INSERT INTO queue_sync_meta (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = CASE
         WHEN CAST(excluded.value AS INTEGER) > CAST(queue_sync_meta.value AS INTEGER)
         THEN excluded.value
         ELSE queue_sync_meta.value
       END,
       updated_at = excluded.updated_at`,
    [LAST_SCANNED_KEY, String(Math.floor(timestampMs)), Date.now()],
  );
}

export async function clearQueueDatabase(): Promise<void> {
  // noop de compatibilidad; la BD se cierra con closeQueue
}
