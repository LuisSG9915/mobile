import { expect, it } from "vitest";
import { matchPrivateAssets } from "./private-match";

const local = (assetId: string, extra = {}) => ({
  assetId,
  takenAt: 5_000,
  width: 4000,
  height: 3000,
  remoteId: null,
  sha256: null,
  ...extra,
});
const remote = [{ id: "r1", sha256: "s1", takenAt: 5_400, width: 3000, height: 4000 }];

it("reconoce lo privado por id, por contenido y, sin enlace, por fecha y tamaño", () => {
  expect(
    matchPrivateAssets(
      [
        local("id", { remoteId: "r1", takenAt: 1 }),
        local("hash", { sha256: "s1", takenAt: 1 }),
        local("dudosa"),
        local("otra-enlazada", { remoteId: "r2" }),
        local("otra-fecha", { takenAt: 9_000 }),
      ],
      remote,
    ),
  ).toEqual(["id", "hash", "dudosa"]);
});
