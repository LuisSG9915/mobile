import type { SQLInputValue } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { VECTOR_SIZE, vectorToBytes } from "./cluster";
import type { PhotoInput } from "./types";

// Con un import normal, Vite intenta empaquetar node:sqlite en Node 22 y falla.
const { DatabaseSync } = process.getBuiltinModule("node:sqlite");

/** Base real en memoria (node:sqlite) con la misma forma que expo-sqlite. */
const h = vi.hoisted(() => ({ user: "u1" as string | null, db: null as unknown }));

function fakeExpoSqlite() {
  const db = new DatabaseSync(":memory:");
  return {
    raw: db,
    execSync: (sql: string) => db.exec(sql),
    runSync: (sql: string, params: SQLInputValue[] = []) => {
      const r = db.prepare(sql).run(...params);
      return { changes: Number(r.changes), lastInsertRowId: Number(r.lastInsertRowid) };
    },
    getAllSync: (sql: string, params: SQLInputValue[] = []) => db.prepare(sql).all(...params),
    getFirstSync: (sql: string, params: SQLInputValue[] = []) =>
      db.prepare(sql).get(...params) ?? null,
    withTransactionSync: (fn: () => void) => {
      db.exec("BEGIN");
      try {
        fn();
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };
}

vi.mock("expo-sqlite", () => ({ openDatabaseSync: () => h.db }));
vi.mock("../queue/db", () => ({ getActiveUserId: () => h.user }));
vi.mock("./engine", () => ({ faceEngine: { databaseDirectory: () => "/privado" } }));

type Db = typeof import("./db");
let m: Db;

function vector(degrees: number): string {
  const v = new Float32Array(VECTOR_SIZE);
  v[0] = Math.cos((degrees * Math.PI) / 180);
  v[1] = Math.sin((degrees * Math.PI) / 180);
  return btoa(String.fromCharCode(...vectorToBytes(v)));
}
const photo = (assetId: string, modified = 1): PhotoInput => ({
  assetId,
  uri: `file:///${assetId}.jpg`,
  albumId: "camara",
  modified,
  takenAt: 1000,
});
function add(assetId: string, ...degrees: number[]) {
  m.beginPhoto(photo(assetId));
  m.savePhoto(photo(assetId), {
    width: 100,
    height: 100,
    faces: degrees.map((d) => ({
      x: 0,
      y: 0,
      width: 0.5,
      height: 0.5,
      score: 0.9,
      vector: vector(d),
      crop: "Zm90bw==",
    })),
  });
}
const personOf = (assetId: string) =>
  m.getFaceRows().find((r) => r.assetId === assetId)?.personId ?? null;
const always = () => true;
const now = async () => {};

beforeEach(async () => {
  h.user = "u1";
  h.db = fakeExpoSqlite();
  vi.resetModules();
  // @ts-expect-error -- import nativo explícito
  m = await import("./db.ts");
});

describe("base de caras", () => {
  it("agrupa a la misma persona y separa a las que salen juntas", () => {
    add("a", 0);
    add("b", 10, 170);
    add("c", 5);
    expect(personOf("a")).toBe(personOf("c"));
    expect(m.getPersons()).toHaveLength(2);
    expect(m.getFaceCrop(m.getFaceRows()[0].faceId)).toBe("data:image/jpeg;base64,Zm90bw==");
  });

  it("al olvidar una foto borra caras y persona, pero conserva a quien tiene nombre", () => {
    add("a", 0);
    add("b", 170);
    const ana = personOf("a") as number;
    m.renamePerson(ana, "  Ana ");
    m.forgetAssets(["a", "b"]);
    expect(m.getFaceRows()).toEqual([]);
    expect(m.getPersons()).toEqual([{ id: ana, name: "Ana", hidden: false }]);
    // Si sus fotos vuelven, se la reconoce.
    add("c", 5);
    expect(personOf("c")).toBe(ana);
  });

  it("no guarda una foto que se olvidó mientras se analizaba", () => {
    m.beginPhoto(photo("a"));
    m.forgetAssets(["a"]);
    m.savePhoto(photo("a"), { width: 1, height: 1, faces: [] });
    expect(m.getPhotoStates().size).toBe(0);
  });

  it("cuenta los intentos y empieza de cero si el archivo cambia", () => {
    m.beginPhoto(photo("a"));
    m.beginPhoto(photo("a"));
    expect(m.getPhotoStates().get("a")).toMatchObject({ done: false, attempts: 2 });
    add("b", 0);
    m.beginPhoto(photo("b", 2));
    expect(m.getPhotoStates().get("b")).toMatchObject({ modified: 2, done: false, attempts: 1 });
    expect(m.getFaceRows()).toEqual([]);
  });

  it("une grupos que acaban pareciéndose, salvo si salen juntos en una foto", async () => {
    // A 70 grados nacen separados; las siguientes caras acercan la media del primero.
    const build = (together: boolean) => {
      add("a", 0);
      if (together) add("b", 0, 70);
      else add("b", 70);
      for (const [i, d] of [30, 40, 45, 45].entries()) add(`c${i}`, d);
    };
    build(true);
    expect(await m.mergeSimilar(always, now)).toBe(0);
    m.deleteAllFaces();
    build(false);
    expect(m.getPersons()).toHaveLength(2);
    expect(await m.mergeSimilar(always, now)).toBe(1);
    expect(m.getPersons()).toHaveLength(1);
    expect(m.getFaceRows(personOf("a") as number)).toHaveLength(6);
  });

  it("no une a quien recibe un nombre distinto mientras se comparan los grupos", async () => {
    add("a", 0);
    add("b", 70);
    for (const [i, d] of [30, 40, 45, 45].entries()) add(`c${i}`, d);
    const [a, b] = [personOf("a") as number, personOf("b") as number];
    m.renamePerson(a, "Ana");
    expect(await m.mergeSimilar(always, async () => m.renamePerson(b, "Eva"))).toBe(0);
    expect(m.getPersons().map((p) => p.name)).toEqual(["Ana", "Eva"]);
  });

  it("al unir a mano se conserva el nombre de la persona elegida", () => {
    add("a", 0);
    add("b", 170);
    const [a, b] = [personOf("a") as number, personOf("b") as number];
    m.renamePerson(b, "Ana");
    m.mergePersons(a, b);
    expect(personOf("b")).toBe(a);
    expect(m.getPersons()).toEqual([{ id: a, name: "Ana", hidden: false }]);
  });

  it("«no es esta persona» saca la cara y la unión automática no la devuelve", async () => {
    for (const id of ["a", "b", "c", "d"]) add(id, 0);
    const p = personOf("a") as number;
    m.detachFromPerson(p, ["d"]);
    expect(await m.mergeSimilar(always, now)).toBe(0);
    expect(personOf("d")).toBeNull();
    expect(m.getFaceRows(p)).toHaveLength(3);
  });

  it("cada cuenta ve solo lo suyo y borrar no toca a la otra", () => {
    add("a", 0);
    h.user = "u2";
    expect(m.getPersons()).toEqual([]);
    add("a", 0);
    m.deleteAllFaces();
    expect(m.getFaceRows()).toEqual([]);
    h.user = "u1";
    expect(m.getFaceRows()).toHaveLength(1);
    h.user = null;
    expect(m.getFaceRows()).toEqual([]);
  });
});
