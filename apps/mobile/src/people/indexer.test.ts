import { beforeEach, expect, it, vi } from "vitest";
import { toWallClockUtc } from "../lib/wall-clock";

const h = vi.hoisted(() => ({
  user: "u1" as string | null,
  kv: new Map<string, string>(),
  access: "all",
  assets: [] as { id: string; modificationTime: number }[],
  privateFails: false,
  privateItems: [] as unknown[],
  hidden: new Set<string>(),
  states: new Map<string, unknown>(),
  forgotten: [] as string[],
  saved: [] as string[],
  analyze: vi.fn(async (_uri: string): Promise<unknown> => ({ width: 1, height: 1, faces: [] })),
  merges: 0,
  app: { currentState: "active" },
}));

vi.mock("react-native", () => ({ AppState: h.app, Platform: { OS: "android" } }));
vi.mock("expo-media-library/legacy", () => ({
  MediaType: { photo: "photo" },
  SortBy: { creationTime: "creationTime" },
  getAssetsAsync: async () => ({
    assets: h.assets.map((a) => ({
      ...a,
      uri: `file:///${a.id}`,
      albumId: "camara",
      creationTime: 1,
      width: 10,
      height: 10,
    })),
    hasNextPage: false,
  }),
}));
vi.mock("../api/client", () => ({
  api: {
    privateMedia: async () => {
      if (h.privateFails) throw new Error("sin red");
      return { items: h.privateItems, nextCursor: null };
    },
  },
}));
vi.mock("../lib/private-media", () => ({ hiddenPrivateAssets: () => h.hidden }));
vi.mock("../lib/store", () => ({
  useSettings: { getState: () => ({ syncedAlbumIds: ["camara"] }) },
}));
vi.mock("../queue/db", () => ({
  getActiveUserId: () => h.user,
  getQueueItems: () => [],
  kvGet: (k: string) => h.kv.get(k) ?? null,
  kvSet: (k: string, v: string) => void h.kv.set(k, v),
}));
vi.mock("../queue/permissions", () => ({ getMediaAccess: async () => h.access }));
vi.mock("../queue/processor", () => ({ isRunning: () => false }));
vi.mock("./engine", () => ({ faceEngine: { analyze: h.analyze, release: async () => {} } }));
vi.mock("./db", () => ({
  beginPhoto: () => {},
  deleteAllFaces: () => {},
  forgetAssets: (ids: string[]) => void h.forgotten.push(...ids),
  getPhotoStates: () => h.states,
  mergeSimilar: async () => void h.merges++,
  relocatePhotos: () => {},
  savePhoto: (p: { assetId: string }) => void h.saved.push(p.assetId),
}));

async function load() {
  vi.resetModules();
  // @ts-expect-error -- import nativo explícito
  const indexer: typeof import("./indexer") = await import("./indexer.ts");
  const { usePeople } = await import("./state");
  return { ...indexer, status: () => usePeople.getState().status };
}
const state = (extra = {}) => ({
  modified: 1,
  uri: "",
  albumId: "camara",
  done: true,
  attempts: 1,
  ...extra,
});

beforeEach(() => {
  h.user = "u1";
  h.kv = new Map([["people_enabled:u1", "1"]]);
  h.access = "all";
  h.assets = ["a", "b"].map((id) => ({ id, modificationTime: 1 }));
  h.privateFails = false;
  h.privateItems = [];
  h.hidden = new Set();
  h.states = new Map();
  h.forgotten = [];
  h.saved = [];
  h.merges = 0;
  h.app.currentState = "active";
  h.analyze.mockReset().mockResolvedValue({ width: 1, height: 1, faces: [] });
});

it("no hace nada si no se activó", async () => {
  h.kv.clear();
  await (await load()).indexPeople();
  expect(h.analyze).not.toHaveBeenCalled();
});

it("analiza lo nuevo, salta lo hecho y olvida lo que ya no está", async () => {
  h.states = new Map([
    ["a", state()],
    ["borrada", state()],
  ]);
  const m = await load();
  await m.indexPeople();
  expect(h.saved).toEqual(["b"]);
  expect(h.forgotten).toEqual(["borrada"]);
  expect(h.merges).toBe(1);
  expect(m.status()).toBe("idle");
});

it("con acceso parcial no olvida lo que no ve", async () => {
  h.access = "limited";
  h.states = new Map([["fuera", state()]]);
  await (await load()).indexPeople();
  expect(h.forgotten).toEqual([]);
});

it("sin poder consultar lo privado no analiza nada", async () => {
  h.privateFails = true;
  const m = await load();
  await m.indexPeople();
  expect(h.analyze).not.toHaveBeenCalled();
  expect(m.status()).toBe("offline");
});

it("excluye lo privado, aunque se marcara desde otro dispositivo", async () => {
  h.hidden = new Set(["a"]);
  h.privateItems = [{ id: "r", sha256: "s", takenAt: toWallClockUtc(1000), width: 10, height: 10 }];
  await (await load()).indexPeople();
  expect(h.analyze).not.toHaveBeenCalled();
});

it("descarta el resultado si se cierra la sesión a mitad de una foto", async () => {
  const m = await load();
  h.analyze.mockImplementationOnce(async () => {
    m.stopIndexing();
    h.user = null;
    return { width: 1, height: 1, faces: [] };
  });
  await m.indexPeople();
  expect(h.saved).toEqual([]);
});

it("no guarda una foto que se hizo privada mientras se analizaba", async () => {
  h.analyze.mockImplementationOnce(async () => {
    h.hidden = new Set(["a"]);
    return { width: 1, height: 1, faces: [] };
  });
  await (await load()).indexPeople();
  expect(h.saved).toEqual(["b"]);
  expect(h.forgotten).toContain("a");
});

it("una foto ilegible no detiene la pasada; un motor roto sí, sin gastar intentos", async () => {
  h.analyze.mockRejectedValueOnce(Object.assign(new Error("x"), { code: "ERR_FACE_UNSUPPORTED" }));
  await (await load()).indexPeople();
  expect(h.saved).toEqual(["b"]);

  h.assets = Array.from({ length: 9 }, (_, i) => ({ id: `n${i}`, modificationTime: 1 }));
  h.analyze.mockClear().mockRejectedValue(new Error("motor"));
  const m = await load();
  await m.indexPeople();
  expect(h.analyze).toHaveBeenCalledTimes(5);
  expect(h.forgotten).toEqual(["n0", "n1", "n2", "n3", "n4"]);
  expect(m.status()).toBe("failed");
});

it("se detiene al pasar a segundo plano y recuerda unir los grupos después", async () => {
  h.analyze.mockImplementationOnce(async () => {
    h.app.currentState = "background";
    return { width: 1, height: 1, faces: [] };
  });
  await (await load()).indexPeople();
  expect(h.saved).toEqual(["a"]);
  expect(h.merges).toBe(0);
  h.app.currentState = "active";
  h.assets = [];
  await (await load()).indexPeople();
  expect(h.merges).toBe(1);
});
