import { beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  kv: new Map<string, string>(),
  calls: [] as { ids: string[]; isPrivate: boolean }[],
  failAt: -1,
  deleteResult: 0,
  forgotten: [] as string[],
}));
vi.mock("../api/client", () => ({
  api: {
    setPrivate: async (body: { ids: string[]; isPrivate: boolean }) => {
      if (h.calls.length === h.failAt) throw new Error("red");
      h.calls.push(body);
    },
  },
}));
vi.mock("../queue/db", () => ({
  getActiveUserId: () => "u1",
  getAllLocalCopies: (ids: string[]) =>
    ids.filter((id) => !id.startsWith("solo-nube")).map((id) => `asset-${id}`),
  kvGet: (k: string) => h.kv.get(k) ?? null,
  kvSet: (k: string, v: string) => void h.kv.set(k, v),
}));
vi.mock("../people/db", () => ({ forgetAssets: (ids: string[]) => void h.forgotten.push(...ids) }));
vi.mock("./free-space", () => ({ deleteLocalAssets: async () => h.deleteResult }));

beforeEach(() => {
  h.kv.clear();
  h.calls = [];
  h.forgotten = [];
  h.failAt = -1;
  vi.resetModules();
});

it("oculta las copias locales al hacer privado y las muestra al sacarlo", async () => {
  const m = await import("./private-media");
  expect(await m.setPrivate(["a", "solo-nube"], true)).toEqual(["asset-a"]);
  expect([...m.hiddenPrivateAssets()]).toEqual(["asset-a"]);
  expect(h.forgotten).toEqual(["asset-a"]);
  await m.setPrivate(["a"], false);
  expect(m.hiddenPrivateAssets().size).toBe(0);
});

it("divide en lotes y conserva lo ya movido si uno falla", async () => {
  const m = await import("./private-media");
  h.failAt = 1;
  const ids = Array.from({ length: 100 }, (_, i) => String(i));
  await expect(m.setPrivate(ids, true)).rejects.toThrow("red");
  expect(h.calls[0].ids).toHaveLength(80);
  expect(m.hiddenPrivateAssets().size).toBe(80);
});

it("si el usuario no borra las copias, siguen ocultas", async () => {
  const m = await import("./private-media");
  const assets = await m.setPrivate(["a"], true);
  expect(await m.deletePrivateLocalCopies(assets)).toBe(0);
  expect(m.hiddenPrivateAssets().size).toBe(1);
  h.deleteResult = 1;
  await m.deletePrivateLocalCopies(assets);
  expect(m.hiddenPrivateAssets().size).toBe(0);
});
