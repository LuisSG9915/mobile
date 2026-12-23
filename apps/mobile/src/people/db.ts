import * as SQLite from "expo-sqlite";
import { getActiveUserId } from "../queue/db";
import {
  assignFaces,
  bytesToVector,
  type Cluster,
  decodeVector,
  findMerges,
  makeCluster,
  sumVectors,
  vectorToBytes,
} from "./cluster";
import { faceEngine } from "./engine";
import { usePeople } from "./state";
import type { FaceRow, Person, PhotoAnalysis, PhotoInput, PhotoState } from "./types";

/**
 * Caras y personas. Vive en su propia base, dentro de la carpeta que Android excluye de las copias
 * de seguridad: ni la app ni el sistema la sacan del teléfono. Todas las filas van por usuario.
 */
const DDL = `
PRAGMA journal_mode = WAL;
PRAGMA secure_delete = ON;
CREATE TABLE IF NOT EXISTS photos (
  user_id TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  uri TEXT NOT NULL,
  album_id TEXT,
  modified INTEGER NOT NULL,
  taken_at INTEGER NOT NULL,
  width INTEGER NOT NULL DEFAULT 0,
  height INTEGER NOT NULL DEFAULT 0,
  done INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, asset_id)
);
CREATE TABLE IF NOT EXISTS persons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  name TEXT,
  hidden INTEGER NOT NULL DEFAULT 0,
  sum BLOB NOT NULL,
  count INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS persons_user ON persons(user_id);
CREATE TABLE IF NOT EXISTS faces (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  person_id INTEGER,
  x REAL NOT NULL,
  y REAL NOT NULL,
  width REAL NOT NULL,
  height REAL NOT NULL,
  score REAL NOT NULL,
  vector BLOB NOT NULL,
  crop TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS faces_asset ON faces(user_id, asset_id);
CREATE INDEX IF NOT EXISTS faces_person ON faces(person_id);
`;

let instance: SQLite.SQLiteDatabase | null = null;

function open(): SQLite.SQLiteDatabase | null {
  if (!instance && faceEngine) {
    instance = SQLite.openDatabaseSync(
      "photos_faces.db",
      undefined,
      faceEngine.databaseDirectory(),
    );
    instance.execSync(DDL);
  }
  return instance;
}

/** Base y usuario activos, o null si aquí no hay Personas o no hay sesión. */
function context(): { db: SQLite.SQLiteDatabase; user: string } | null {
  const user = getActiveUserId();
  const db = user ? open() : null;
  return db && user ? { db, user } : null;
}

// ---- grupos en memoria ----

let cache: { user: string; clusters: Map<number, Cluster> } | null = null;

function clustersOf(db: SQLite.SQLiteDatabase, user: string): Map<number, Cluster> {
  if (cache?.user !== user) {
    const rows = db.getAllSync<{ id: number; sum: Uint8Array; count: number }>(
      "SELECT id, sum, count FROM persons WHERE user_id = ?",
      [user],
    );
    const clusters = new Map(
      rows.map((r) => [r.id, makeCluster(r.id, bytesToVector(r.sum), r.count)]),
    );
    cache = { user, clusters };
  }
  return cache.clusters;
}

function saveCluster(db: SQLite.SQLiteDatabase, cluster: Cluster): void {
  db.runSync("UPDATE persons SET sum = ?, count = ? WHERE id = ?", [
    vectorToBytes(cluster.sum),
    cluster.count,
    cluster.id,
  ]);
}

/** Todo cambio va en una transacción; si falla, la memoria se vuelve a leer del disco. */
function transaction(db: SQLite.SQLiteDatabase, fn: () => void): void {
  try {
    db.withTransactionSync(fn);
  } catch (err) {
    cache = null;
    throw err;
  }
}

/** Rehace la media de una persona tras quitarle caras. */
function recompute(db: SQLite.SQLiteDatabase, user: string, personId: number): void {
  const vectors = db
    .getAllSync<{ vector: Uint8Array }>("SELECT vector FROM faces WHERE person_id = ?", [personId])
    .map((r) => bytesToVector(r.vector));
  const clusters = clustersOf(db, user);
  if (vectors.length > 0) {
    const next = makeCluster(personId, sumVectors(vectors), vectors.length);
    clusters.set(personId, next);
    saveCluster(db, next);
    return;
  }
  const person = db.getFirstSync<{ name: string | null; hidden: number }>(
    "SELECT name, hidden FROM persons WHERE id = ?",
    [personId],
  );
  const old = clusters.get(personId);
  if (old && (person?.name || person?.hidden)) {
    // Con nombre u oculta se conserva su última media: al volver sus fotos, se reconoce de nuevo.
    const next = makeCluster(personId, old.sum, 0);
    clusters.set(personId, next);
    saveCluster(db, next);
  } else {
    db.runSync("DELETE FROM persons WHERE id = ?", [personId]);
    clusters.delete(personId);
  }
}

function removePhotos(db: SQLite.SQLiteDatabase, user: string, assetIds: string[]): void {
  const list = JSON.stringify(assetIds);
  const touched = db.getAllSync<{ person_id: number }>(
    "SELECT DISTINCT person_id FROM faces WHERE user_id = ? AND person_id IS NOT NULL AND asset_id IN (SELECT value FROM json_each(?))",
    [user, list],
  );
  for (const table of ["faces", "photos"]) {
    db.runSync(
      `DELETE FROM ${table} WHERE user_id = ? AND asset_id IN (SELECT value FROM json_each(?))`,
      [user, list],
    );
  }
  for (const { person_id } of touched) recompute(db, user, person_id);
}

// ---- indexado ----

export function getPhotoStates(): Map<string, PhotoState> {
  const ctx = context();
  if (!ctx) return new Map();
  const rows = ctx.db.getAllSync<{
    asset_id: string;
    modified: number;
    uri: string;
    album_id: string | null;
    done: number;
    attempts: number;
  }>("SELECT asset_id, modified, uri, album_id, done, attempts FROM photos WHERE user_id = ?", [
    ctx.user,
  ]);
  return new Map(
    rows.map((r) => [
      r.asset_id,
      {
        modified: r.modified,
        uri: r.uri,
        albumId: r.album_id,
        done: r.done === 1,
        attempts: r.attempts,
      },
    ]),
  );
}

/** Fotos movidas de carpeta sin cambiar su contenido: se actualiza dónde están, sin reanalizar. */
export function relocatePhotos(photos: Pick<PhotoInput, "assetId" | "uri" | "albumId">[]): void {
  const ctx = context();
  if (!ctx || !photos.length) return;
  transaction(ctx.db, () => {
    for (const p of photos) {
      ctx.db.runSync("UPDATE photos SET uri = ?, album_id = ? WHERE user_id = ? AND asset_id = ?", [
        p.uri,
        p.albumId,
        ctx.user,
        p.assetId,
      ]);
    }
  });
}

/**
 * Apunta el intento ANTES de analizar: si una foto tumba el proceso, tras unos cuantos arranques se
 * deja por imposible en vez de cerrar la app cada vez.
 */
export function beginPhoto(photo: PhotoInput): void {
  const ctx = context();
  if (!ctx) return;
  const { db, user } = ctx;
  transaction(db, () => {
    const known = db.getFirstSync<{ modified: number }>(
      "SELECT modified FROM photos WHERE user_id = ? AND asset_id = ?",
      [user, photo.assetId],
    );
    // El archivo cambió: sus caras de antes ya no valen.
    if (known && known.modified !== photo.modified) removePhotos(db, user, [photo.assetId]);
    db.runSync(
      `INSERT INTO photos (user_id, asset_id, uri, album_id, modified, taken_at, attempts)
       VALUES (?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT (user_id, asset_id) DO UPDATE SET attempts = attempts + 1`,
      [user, photo.assetId, photo.uri, photo.albumId, photo.modified, photo.takenAt],
    );
  });
}

/** Guarda las caras de una foto y las reparte entre las personas conocidas o en personas nuevas. */
export function savePhoto(photo: PhotoInput, analysis: PhotoAnalysis): void {
  const ctx = context();
  if (!ctx) return;
  const { db, user } = ctx;
  transaction(db, () => {
    const updated = db.runSync(
      "UPDATE photos SET done = 1, width = ?, height = ? WHERE user_id = ? AND asset_id = ? AND done = 0",
      [analysis.width, analysis.height, user, photo.assetId],
    );
    // Se borró o se hizo privada mientras se analizaba.
    if (updated.changes === 0) return;
    const clusters = clustersOf(db, user);
    const vectors = analysis.faces.map((f) => decodeVector(f.vector));
    const people = assignFaces(vectors, clusters.values());
    analysis.faces.forEach((face, i) => {
      const vector = vectors[i];
      let personId = people[i];
      const known = personId === null ? undefined : clusters.get(personId);
      if (known) {
        const next = makeCluster(known.id, sumVectors([known.sum, vector]), known.count + 1);
        clusters.set(known.id, next);
        saveCluster(db, next);
      } else {
        personId = db.runSync("INSERT INTO persons (user_id, sum, count) VALUES (?, ?, 1)", [
          user,
          vectorToBytes(vector),
        ]).lastInsertRowId;
        clusters.set(personId, makeCluster(personId, vector, 1));
      }
      db.runSync(
        `INSERT INTO faces (user_id, asset_id, person_id, x, y, width, height, score, vector, crop)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          user,
          photo.assetId,
          personId,
          face.x,
          face.y,
          face.width,
          face.height,
          face.score,
          vectorToBytes(vector),
          face.crop,
        ],
      );
    });
  });
}

/** Olvida fotos borradas, privadas o editadas: caras, recortes y huellas. */
export function forgetAssets(assetIds: string[]): void {
  if (!assetIds.length) return;
  const ctx = context();
  if (!ctx) return;
  transaction(ctx.db, () => removePhotos(ctx.db, ctx.user, assetIds));
  usePeople.getState().emit();
}

function absorb(db: SQLite.SQLiteDatabase, user: string, keepId: number, dropId: number): void {
  const clusters = clustersOf(db, user);
  const keep = clusters.get(keepId);
  const drop = clusters.get(dropId);
  if (!keep || !drop || keepId === dropId) return;
  db.runSync("UPDATE faces SET person_id = ? WHERE person_id = ? AND user_id = ?", [
    keepId,
    dropId,
    user,
  ]);
  db.runSync(
    "UPDATE persons SET name = COALESCE(name, (SELECT name FROM persons WHERE id = ?)) WHERE id = ?",
    [dropId, keepId],
  );
  db.runSync("DELETE FROM persons WHERE id = ?", [dropId]);
  clusters.delete(dropId);
  const next = makeCluster(keepId, sumVectors([keep.sum, drop.sum]), keep.count + drop.count);
  clusters.set(keepId, next);
  saveCluster(db, next);
}

/** Une grupos que resultaron ser la misma persona. Devuelve cuántos. */
export async function mergeSimilar(
  shouldContinue: () => boolean,
  pause: () => Promise<void>,
): Promise<number> {
  let total = 0;
  // Cada vuelta cambia las medias y puede descubrir otra pareja; el tope solo evita sorpresas.
  for (let round = 0; round < 10; round++) {
    const ctx = context();
    if (!ctx || !shouldContinue()) return total;
    const { db, user } = ctx;
    const allowed = (keepId: number, dropId: number, people: Map<number, Person>) => {
      const a = people.get(keepId);
      const b = people.get(dropId);
      if (!a || !b || a.hidden !== b.hidden || (a.name && b.name)) return false;
      return !db.getFirstSync(
        "SELECT 1 FROM faces a JOIN faces b ON a.user_id = b.user_id AND a.asset_id = b.asset_id WHERE a.person_id = ? AND b.person_id = ? LIMIT 1",
        [keepId, dropId],
      );
    };
    const readPeople = () => new Map(getPersons().map((p) => [p.id, p]));
    const before = readPeople();
    const merges = await findMerges(
      [...clustersOf(db, user).values()],
      (keep, drop) => allowed(keep.id, drop.id, before),
      pause,
    );
    // `pause` cedió el hilo: pudo cambiar la sesión o que se desactivara Personas.
    if (!merges.length || !shouldContinue() || context()?.user !== user) return total;
    // Y también que el usuario pusiera un nombre u ocultara a alguien: se vuelve a comprobar.
    const now = readPeople();
    const valid = merges.filter((m) => allowed(m.keep, m.drop, now));
    transaction(db, () => {
      for (const m of valid) absorb(db, user, m.keep, m.drop);
    });
    if (!valid.length) return total;
    total += valid.length;
  }
  return total;
}

// ---- lectura y correcciones ----

export function getPersons(): Person[] {
  const ctx = context();
  if (!ctx) return [];
  return ctx.db
    .getAllSync<{ id: number; name: string | null; hidden: number }>(
      "SELECT id, name, hidden FROM persons WHERE user_id = ?",
      [ctx.user],
    )
    .map((p) => ({ id: p.id, name: p.name, hidden: p.hidden === 1 }));
}

export function getFaceRows(personId?: number): FaceRow[] {
  const ctx = context();
  if (!ctx) return [];
  return ctx.db.getAllSync<FaceRow>(
    `SELECT f.person_id AS personId, f.id AS faceId, f.asset_id AS assetId, p.album_id AS albumId,
            p.uri AS uri, p.taken_at AS takenAt, p.width AS width, p.height AS height,
            f.score * f.width * p.width * f.height * p.height AS quality
     FROM faces f JOIN photos p ON p.user_id = f.user_id AND p.asset_id = f.asset_id
     WHERE f.user_id = ? AND f.person_id IS NOT NULL ${personId === undefined ? "" : "AND f.person_id = ?"}
     ORDER BY p.taken_at DESC, p.asset_id DESC`,
    personId === undefined ? [ctx.user] : [ctx.user, personId],
  );
}

export function getFaceCrop(faceId: number): string | null {
  const ctx = context();
  const row = ctx?.db.getFirstSync<{ crop: string }>(
    "SELECT crop FROM faces WHERE id = ? AND user_id = ?",
    [faceId, ctx.user],
  );
  return row ? `data:image/jpeg;base64,${row.crop}` : null;
}

export function renamePerson(personId: number, name: string | null): void {
  const ctx = context();
  if (!ctx) return;
  ctx.db.runSync("UPDATE persons SET name = ? WHERE id = ? AND user_id = ?", [
    name?.trim() || null,
    personId,
    ctx.user,
  ]);
  usePeople.getState().emit();
}

export function setPersonHidden(personId: number, hidden: boolean): void {
  const ctx = context();
  if (!ctx) return;
  ctx.db.runSync("UPDATE persons SET hidden = ? WHERE id = ? AND user_id = ?", [
    hidden ? 1 : 0,
    personId,
    ctx.user,
  ]);
  usePeople.getState().emit();
}

/** Une dos personas a petición del usuario. Conserva el nombre de `keepId`. */
export function mergePersons(keepId: number, dropId: number): void {
  const ctx = context();
  if (!ctx) return;
  transaction(ctx.db, () => absorb(ctx.db, ctx.user, keepId, dropId));
  usePeople.getState().emit();
}

/**
 * «No es esta persona»: la cara queda sin asignar para siempre. El reparto automático solo mira
 * fotos nuevas, así que nadie la vuelve a meter.
 */
export function detachFromPerson(personId: number, assetIds: string[]): void {
  const ctx = context();
  if (!ctx) return;
  transaction(ctx.db, () => {
    ctx.db.runSync(
      "UPDATE faces SET person_id = NULL WHERE user_id = ? AND person_id = ? AND asset_id IN (SELECT value FROM json_each(?))",
      [ctx.user, personId, JSON.stringify(assetIds)],
    );
    recompute(ctx.db, ctx.user, personId);
  });
  usePeople.getState().emit();
}

/** Borra todas las caras, huellas y nombres del usuario activo. */
export function deleteAllFaces(): void {
  const ctx = context();
  if (!ctx) return;
  transaction(ctx.db, () => {
    for (const table of ["faces", "photos", "persons"]) {
      ctx.db.runSync(`DELETE FROM ${table} WHERE user_id = ?`, [ctx.user]);
    }
  });
  cache = null;
  // Que tampoco queden en el registro de escritura.
  ctx.db.execSync("PRAGMA wal_checkpoint(TRUNCATE);");
  usePeople.getState().emit();
}
