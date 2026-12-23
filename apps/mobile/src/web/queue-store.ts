import type { QueueItem } from "../queue/types";

/**
 * Wrapper mínimo sobre IndexedDB nativo (sin librerías). BD "photos.queue" v1:
 *
 * - items:    keyPath ["userId","assetId"], índice byUser(userId).
 *             QueueItem + next_retry_at + userId (metadatos de la cola).
 * - files:    keyPath ["userId","assetId"], índice byUser(userId).
 *             { userId, assetId, name, type, lastModified, size, chunkSize,
 *             chunkCount } (solo metadatos).
 * - chunks:   keyPath ["userId","assetId","index"], índices byAsset y byUser.
 *             { userId, assetId, index, data: ArrayBuffer }.
 *             El archivo se guarda en trozos de CHUNK_SIZE: elegir un vídeo
 *             grande ya no duplica el archivo entero en RAM ni en un único
 *             registro de IndexedDB.
 * - accounts: keyPath userId. { userId, epoch }. El epoch invalida escrituras
 *             tardías: cada escritura re-lee la cuenta dentro de la MISMA
 *             transacción y aborta si el epoch ya no es el del contexto activo.
 */

// assetId duplica asset_id: el keyPath ["userId","assetId"] necesita el campo
// en camelCase mientras QueueItem conserva el snake_case del esquema SQLite.
export type QueueRow = QueueItem & {
  userId: string;
  assetId: string;
  next_retry_at: number;
};

export type FileMetaRow = {
  userId: string;
  assetId: string;
  name: string;
  type: string;
  lastModified: number;
  size: number;
  chunkSize: number;
  chunkCount: number;
};

/** Archivo reconstruido: metadatos + trozos en orden. */
export type FileRow = FileMetaRow & { data: ArrayBuffer[] };

type ChunkRow = { userId: string; assetId: string; index: number; data: ArrayBuffer };

type AccountRow = { userId: string; epoch: number };

export type QueueContext = { userId: string; epoch: number };

const DB_NAME = "photos.queue";
const DB_VERSION = 3;

/** Tamaño de trozo al persistir archivos: pico de RAM al elegir, no el archivo entero. */
export const CHUNK_SIZE = 4 * 1024 * 1024;

const CONTEXT_ERROR = "El contexto de la cola ya no es válido.";

let dbPromise: Promise<IDBDatabase> | null = null;
let activeContext: QueueContext | null = null;
const closeListeners = new Set<() => void>();

function mapError(e: unknown): Error {
  // No depender de `instanceof DOMException`: los errores de IndexedDB pueden
  // venir de otro realm (o de fake-indexeddb en tests) con identidad distinta.
  const name = (e as { name?: string } | null | undefined)?.name ?? "";
  switch (name) {
    case "QuotaExceededError":
      return new Error("No hay espacio suficiente en el dispositivo para guardar los archivos.");
    case "SecurityError":
      return new Error("El navegador bloqueó el acceso al almacenamiento local.");
    case "AbortError":
      return new Error(CONTEXT_ERROR);
    default:
      if (e instanceof Error && name === "Error") return e;
      return new Error("No se pudo acceder al almacenamiento local del navegador.");
  }
}

/** Promesa sobre un IDBRequest. Los errores se traducen a mensajes en español. */
function req<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(mapError(request.error));
  });
}

/** Resuelve cuando la transacción hace commit; rechaza si aborta. */
function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(mapError(tx.error));
    tx.onerror = () => {}; // el error concreto llega por tx.onabort
  });
}

/**
 * Pide almacenamiento persistente para que el navegador no desaloje la cola
 * pendiente bajo presión de cuota. Es idempotente; Safari puede rechazarlo si
 * no hay gesto del usuario y eso no es un error.
 */
export function requestPersistentStorage(): void {
  try {
    const p = navigator.storage?.persist?.();
    if (p) void p.catch(() => {});
  } catch {}
}

/**
 * v2 guardaba el archivo entero en `files.data` (ArrayBuffer). Al subir a v3 se
 * parte en trozos dentro de la misma transacción de upgrade, para que la cola
 * pendiente sobreviva sin perder archivos.
 */
function migrateWholeFiles(tx: IDBTransaction | null): void {
  if (!tx) return;
  const cursorReq = tx.objectStore("files").openCursor();
  cursorReq.onsuccess = () => {
    const cursor = cursorReq.result;
    if (!cursor) return;
    const row = cursor.value as FileMetaRow & { data?: ArrayBuffer };
    if (row.data instanceof ArrayBuffer) {
      const { data, ...meta } = row;
      const chunkCount = data.byteLength === 0 ? 0 : Math.ceil(data.byteLength / CHUNK_SIZE);
      const chunks = tx.objectStore("chunks");
      for (let i = 0; i < chunkCount; i++) {
        chunks.put({
          userId: row.userId,
          assetId: row.assetId,
          index: i,
          data: data.slice(i * CHUNK_SIZE, Math.min((i + 1) * CHUNK_SIZE, data.byteLength)),
        });
      }
      cursor.update({
        ...meta,
        size: data.byteLength,
        chunkSize: CHUNK_SIZE,
        chunkCount,
      });
    }
    cursor.continue();
  };
}

export function openQueueDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  const p = new Promise<IDBDatabase>((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (e) {
      reject(mapError(e));
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("items")) {
        const items = db.createObjectStore("items", { keyPath: ["userId", "assetId"] });
        items.createIndex("byUser", "userId");
      }
      if (!db.objectStoreNames.contains("files")) {
        const files = db.createObjectStore("files", { keyPath: ["userId", "assetId"] });
        files.createIndex("byUser", "userId");
      }
      if (!db.objectStoreNames.contains("chunks")) {
        const chunks = db.createObjectStore("chunks", {
          keyPath: ["userId", "assetId", "index"],
        });
        chunks.createIndex("byAsset", ["userId", "assetId"]);
        chunks.createIndex("byUser", "userId");
        migrateWholeFiles(request.transaction);
      }
      if (!db.objectStoreNames.contains("accounts")) {
        db.createObjectStore("accounts", { keyPath: "userId" });
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      // Si otra pestaña pide una versión nueva, soltar la conexión para no
      // bloquear su upgrade.
      db.onversionchange = () => {
        db.close();
        if (dbPromise === p) dbPromise = null;
      };
      requestPersistentStorage();
      resolve(db);
    };
    request.onerror = () => reject(mapError(request.error));
    request.onblocked = () =>
      reject(
        new Error(
          "El almacenamiento local está bloqueado por otra pestaña. Ciérrala e inténtalo de nuevo.",
        ),
      );
  });
  dbPromise = p;
  // Si la apertura falla, permitir reintentos en la próxima llamada.
  p.catch(() => {
    if (dbPromise === p) dbPromise = null;
  });
  return p;
}

/** Cierra la conexión IDB y avisa a los listeners (p. ej. caché de File). */
export function closeQueueDb(): void {
  const p = dbPromise;
  dbPromise = null;
  if (p)
    p.then(
      (db) => db.close(),
      () => {},
    );
  for (const cb of closeListeners) {
    try {
      cb();
    } catch {}
  }
}

/** Registra un callback a ejecutar al cerrar la cola (closeQueueDb). */
export function onQueueClose(cb: () => void): void {
  closeListeners.add(cb);
}

/** Contexto activo {userId, epoch}: lo fija db.web.ts en initializeQueue. */
export function setActiveContext(ctx: QueueContext | null): void {
  activeContext = ctx;
}

export function getActiveContext(): QueueContext | null {
  return activeContext;
}

function requireContext(userId: string): QueueContext {
  const ctx = activeContext;
  if (!ctx || ctx.userId !== userId) throw new Error(CONTEXT_ERROR);
  return ctx;
}

/**
 * Valida dentro de la transacción que la cuenta del usuario sigue en el epoch
 * del contexto activo. Si falta el registro o difiere, aborta con CONTEXT_ERROR.
 */
async function checkAccountEpoch(tx: IDBTransaction, ctx: QueueContext): Promise<void> {
  const account = await req<AccountRow | undefined>(tx.objectStore("accounts").get(ctx.userId));
  if (!account || account.epoch !== ctx.epoch) throw new Error(CONTEXT_ERROR);
}

/**
 * Ejecuta fn dentro de una transacción readwrite sobre las stores dadas y
 * resuelve tras el commit. Si fn lanza, aborta la transacción.
 */
async function inWriteTx<T>(stores: string[], fn: (tx: IDBTransaction) => Promise<T>): Promise<T> {
  const db = await openQueueDb();
  const tx = db.transaction(stores, "readwrite");
  const done = txDone(tx);
  done.catch(() => {}); // evita unhandled rejection si fn rechaza primero
  try {
    const result = await fn(tx);
    await done;
    return result;
  } catch (e) {
    try {
      tx.abort();
    } catch {}
    throw e;
  }
}

/** Metadatos de todos los items de un usuario (sin blobs). */
export async function loadItems(userId: string): Promise<QueueRow[]> {
  const db = await openQueueDb();
  const tx = db.transaction("items", "readonly");
  return req<QueueRow[]>(tx.objectStore("items").index("byUser").getAll(userId));
}

/**
 * Inserta la fila de cola y, si hay archivo, sus trozos. Los trozos se escriben
 * de uno en uno (pico de RAM = CHUNK_SIZE) y la fila se crea al final: la cola
 * nunca ve un item con el archivo incompleto. Si algo falla se limpian los
 * trozos ya escritos.
 */
export async function saveItemWithFile(row: QueueRow, file: File | null): Promise<void> {
  if (!file) {
    await inWriteTx(["items", "accounts"], async (tx) => {
      const ctx = requireContext(row.userId);
      await checkAccountEpoch(tx, ctx);
      tx.objectStore("items").put(row);
    });
    return;
  }

  const chunkCount = file.size === 0 ? 0 : Math.ceil(file.size / CHUNK_SIZE);
  const meta: FileMetaRow = {
    userId: row.userId,
    assetId: row.asset_id,
    name: file.name,
    type: file.type,
    lastModified: file.lastModified,
    size: file.size,
    chunkSize: CHUNK_SIZE,
    chunkCount,
  };

  try {
    for (let i = 0; i < chunkCount; i++) {
      const data = await file.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE).arrayBuffer();
      await inWriteTx(["chunks", "accounts"], async (tx) => {
        const ctx = requireContext(row.userId);
        await checkAccountEpoch(tx, ctx);
        tx.objectStore("chunks").put({
          userId: row.userId,
          assetId: row.asset_id,
          index: i,
          data,
        });
      });
    }
    await inWriteTx(["items", "files", "accounts"], async (tx) => {
      const ctx = requireContext(row.userId);
      await checkAccountEpoch(tx, ctx);
      tx.objectStore("files").put(meta);
      tx.objectStore("items").put(row);
    });
  } catch (e) {
    // Best effort: no dejar trozos huérfanos si falló la cuota o el epoch.
    await deleteFile(row.userId, row.asset_id).catch(() => {});
    throw mapError(e);
  }
}

/** Borra metadatos y todos los trozos del archivo dentro de una transacción. */
async function deleteAssetFileTx(
  tx: IDBTransaction,
  userId: string,
  assetId: string,
): Promise<void> {
  tx.objectStore("files").delete([userId, assetId]);
  const keys = await req<IDBValidKey[]>(
    tx.objectStore("chunks").index("byAsset").getAllKeys([userId, assetId]),
  );
  const chunks = tx.objectStore("chunks");
  for (const key of keys) chunks.delete(key);
}

/**
 * Lee, muta y regraba un item en una transacción items+accounts (valida epoch).
 * opts.deleteFile borra además el blob en la misma tx (items+files+accounts),
 * para que el estado terminal y la limpieza del archivo sean atómicos.
 * Devuelve la fila resultante, o null si el item no existe.
 */
export async function updateItem(
  userId: string,
  assetId: string,
  mutator: (row: QueueRow) => QueueRow | null,
  opts: { deleteFile?: boolean } = {},
): Promise<QueueRow | null> {
  const stores = opts.deleteFile ? ["items", "files", "chunks", "accounts"] : ["items", "accounts"];
  return inWriteTx(stores, async (tx) => {
    const ctx = requireContext(userId);
    await checkAccountEpoch(tx, ctx);
    const itemsStore = tx.objectStore("items");
    const row = await req<QueueRow | undefined>(itemsStore.get([userId, assetId]));
    if (opts.deleteFile) await deleteAssetFileTx(tx, userId, assetId);
    if (!row) return null;
    const next = mutator(row);
    if (!next) return row;
    itemsStore.put(next);
    return next;
  });
}

/** Aplica el mutador a todos los items del usuario en una sola transacción. */
export async function updateUserItems(
  userId: string,
  mutator: (row: QueueRow) => QueueRow | null,
): Promise<QueueRow[]> {
  return inWriteTx(["items", "accounts"], async (tx) => {
    const ctx = requireContext(userId);
    await checkAccountEpoch(tx, ctx);
    const itemsStore = tx.objectStore("items");
    const rows = await req<QueueRow[]>(itemsStore.index("byUser").getAll(userId));
    const updated: QueueRow[] = [];
    for (const row of rows) {
      const next = mutator(row);
      if (next) {
        itemsStore.put(next);
        updated.push(next);
      }
    }
    return updated;
  });
}

/** Devuelve metadatos + trozos del archivo, o undefined si no existe. */
export async function loadFile(userId: string, assetId: string): Promise<FileRow | undefined> {
  const db = await openQueueDb();
  const tx = db.transaction(["files", "chunks"], "readonly");
  const meta = await req<(FileMetaRow & { data?: ArrayBuffer | Blob }) | undefined>(
    tx.objectStore("files").get([userId, assetId]),
  );
  if (!meta) return undefined;
  if (meta.data instanceof ArrayBuffer) {
    // Resto de v2 que no pasó por el upgrade: se normaliza a un trozo.
    return {
      ...meta,
      size: meta.data.byteLength,
      chunkSize: CHUNK_SIZE,
      chunkCount: 1,
      data: [meta.data],
    };
  }
  if (meta.data && typeof (meta.data as Blob).arrayBuffer === "function") {
    const buffer = await (meta.data as Blob).arrayBuffer();
    return {
      ...meta,
      size: buffer.byteLength,
      chunkSize: CHUNK_SIZE,
      chunkCount: 1,
      data: [buffer],
    };
  }
  const rows = await req<ChunkRow[]>(
    tx.objectStore("chunks").index("byAsset").getAll([userId, assetId]),
  );
  rows.sort((a, b) => a.index - b.index);
  return { ...meta, data: rows.map((r) => r.data) };
}

/** Borra el archivo de un asset (valida epoch como toda escritura). */
export async function deleteFile(userId: string, assetId: string): Promise<void> {
  await inWriteTx(["files", "chunks", "accounts"], async (tx) => {
    const ctx = requireContext(userId);
    await checkAccountEpoch(tx, ctx);
    await deleteAssetFileTx(tx, userId, assetId);
  });
}

/** Borra múltiples items y sus archivos asociados en UNA transacción. */
export async function deleteItems(userId: string, assetIds: string[]): Promise<void> {
  if (!assetIds.length) return;
  await inWriteTx(["items", "files", "chunks", "accounts"], async (tx) => {
    const ctx = requireContext(userId);
    await checkAccountEpoch(tx, ctx);
    const itemsStore = tx.objectStore("items");
    for (const assetId of assetIds) {
      itemsStore.delete([userId, assetId]);
      await deleteAssetFileTx(tx, userId, assetId);
    }
  });
}

/**
 * Borra items, files y la cuenta de un usuario en UNA transacción. No valida
 * contexto: sirve para limpiar restos de cualquier usuario (logout, etc.).
 */
export async function wipeUserQueue(userId: string): Promise<void> {
  const db = await openQueueDb();
  const tx = db.transaction(["items", "files", "chunks", "accounts"], "readwrite");
  const done = txDone(tx);
  done.catch(() => {});
  try {
    const itemsStore = tx.objectStore("items");
    const filesStore = tx.objectStore("files");
    const chunksStore = tx.objectStore("chunks");
    const itemKeys = await req<IDBValidKey[]>(itemsStore.index("byUser").getAllKeys(userId));
    for (const key of itemKeys) itemsStore.delete(key);
    const fileKeys = await req<IDBValidKey[]>(filesStore.index("byUser").getAllKeys(userId));
    for (const key of fileKeys) filesStore.delete(key);
    const chunkKeys = await req<IDBValidKey[]>(chunksStore.index("byUser").getAllKeys(userId));
    for (const key of chunkKeys) chunksStore.delete(key);
    tx.objectStore("accounts").delete(userId);
    await done;
  } catch (e) {
    try {
      tx.abort();
    } catch {}
    throw e;
  }
}

/** Crea la cuenta con epoch 1 o incrementa el existente. Devuelve el epoch. */
export async function createOrBumpEpoch(userId: string): Promise<number> {
  const db = await openQueueDb();
  const tx = db.transaction("accounts", "readwrite");
  const done = txDone(tx);
  done.catch(() => {});
  try {
    const accountsStore = tx.objectStore("accounts");
    const account = await req<AccountRow | undefined>(accountsStore.get(userId));
    const epoch = (account?.epoch ?? 0) + 1;
    accountsStore.put({ userId, epoch });
    await done;
    return epoch;
  } catch (e) {
    try {
      tx.abort();
    } catch {}
    throw e;
  }
}
