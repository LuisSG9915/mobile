import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../api/client", () => ({
  ApiError: class ApiError extends Error {
    constructor(
      public status: number,
      public code: string,
      message: string,
    ) {
      super(message);
    }
  },
  api: {
    checkHashes: vi.fn(),
    initUpload: vi.fn(),
    completeUpload: vi.fn(),
    multipartInit: vi.fn(),
    multipartPresignParts: vi.fn(),
    multipartComplete: vi.fn(),
    albums: vi.fn(),
    createAlbum: vi.fn(),
    addAlbumMedia: vi.fn(),
  },
}));

vi.mock("../../lib/query-client", () => ({
  queryClient: { invalidateQueries: vi.fn(async () => {}) },
}));

import { api } from "../../api/client";
import { toWallClockUtc } from "../../lib/wall-clock";
import * as thumbMod from "../thumb";
import * as uploadMod from "../upload";
import { runTakeoutImport } from "./importer";
import * as fallbackMod from "./media-fallback";
import type { TakeoutMediaItem } from "./parser";

function makeItem(
  name: string,
  content: string,
  opts: Partial<TakeoutMediaItem> = {},
): TakeoutMediaItem {
  const file = new File([content], name, {
    type: name.endsWith(".mp4") ? "video/mp4" : "image/jpeg",
    lastModified: 1_700_000_000_000,
  });
  return {
    path: `Takeout/Google Photos/${opts.albumTitle ?? "Photos from 2024"}/${name}`,
    name,
    ext: name.split(".").pop()?.toLowerCase() ?? "jpg",
    mediaType: name.endsWith(".mp4") ? "video" : "photo",
    size: file.size,
    lastModified: file.lastModified,
    isLiveOrMotion: false,
    albumTitle: null,
    metadata: null,
    getFile: async () => file,
    ...opts,
  };
}

describe("runTakeoutImport", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(fallbackMod, "makeThumbForTakeout").mockResolvedValue({
      blob: new Blob(["webp"], { type: "image/webp" }),
      bytes: 4,
      thumbhash: "AAABBB",
      width: 1200,
      height: 800,
      durationMs: null,
      isFallback: false,
    });
    vi.spyOn(thumbMod, "makeWebPreview").mockResolvedValue(null);
    vi.spyOn(uploadMod, "uploadBlob").mockResolvedValue(undefined);
    vi.spyOn(uploadMod, "uploadPartBlob").mockResolvedValue('"etag-1"');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("deduplica por SHA-256 contra la nube, sube nuevos con metadatos y crea álbumes incluyendo duplicados", async () => {
    const newItem = makeItem("playa.jpg", "unique-photo-bytes", {
      albumTitle: "Vacaciones",
      metadata: {
        takenAt: 1_710_000_000_000,
        caption: "Playa bonita",
        isFavorite: true,
        latitude: 20.6,
        longitude: -87.0,
        trashed: false,
        title: "playa.jpg",
      },
    });
    // Misma foto también en carpeta de año -> debe fusionarse en 1 sola subida
    const sameInYear = makeItem("playa.jpg", "unique-photo-bytes", {
      albumTitle: null,
    });
    // Foto que ya existe en la nube pero pertenece al álbum Vacaciones
    const cloudDup = makeItem("ya_en_nube.jpg", "already-uploaded-bytes", {
      albumTitle: "Vacaciones",
    });

    vi.mocked(api.checkHashes).mockImplementation(async (hashes) => ({
      existing: hashes.length > 1 ? [{ sha256: hashes[1], id: "remote-existing-id" }] : [],
    }));

    vi.mocked(api.initUpload).mockResolvedValue({
      status: "upload",
      id: "remote-new-id",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      thumb: { url: "https://r2.test/thumb", headers: { "content-type": "image/webp" } },
      original: { url: "https://r2.test/orig", headers: { "content-type": "image/jpeg" } },
    });
    vi.mocked(api.completeUpload).mockResolvedValue({ id: "remote-new-id", status: "ready" });
    vi.mocked(api.albums).mockResolvedValue({ albums: [], nextCursor: null });
    vi.mocked(api.createAlbum).mockResolvedValue({
      id: "album-vacaciones",
      title: "Vacaciones",
      coverMediaId: "remote-new-id",
      coverThumbUrl: null,
      coverThumbhash: null,
      mediaCount: 2,
      isShared: false,
      shareToken: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      items: [],
    });

    const report = await runTakeoutImport([newItem, sameInYear, cloudDup]);

    expect(report.imported).toBe(1);
    expect(report.duplicated).toBe(1);
    expect(report.failed).toHaveLength(0);
    expect(report.albumsCreated).toEqual([
      { id: "album-vacaciones", title: "Vacaciones", mediaCount: 2, created: true },
    ]);
    expect(report.metadataStats).toEqual({
      withTakenTime: 1,
      withCaption: 1,
      favorites: 1,
      withGps: 1,
      heicHevcFallback: 0,
    });

    expect(api.initUpload).toHaveBeenCalledTimes(1);
    expect(api.initUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        takenAt: toWallClockUtc(1_710_000_000_000),
        caption: "Playa bonita",
        isFavorite: true,
        latitude: 20.6,
        longitude: -87.0,
      }),
      expect.anything(),
    );
    expect(api.completeUpload).toHaveBeenCalledWith("remote-new-id", expect.anything());
    expect(api.createAlbum).toHaveBeenCalledWith({
      title: "Vacaciones",
      mediaIds: ["remote-new-id", "remote-existing-id"],
    });
  });

  it("reporta fallos individuales sin detener el resto de la importación", async () => {
    const okItem = makeItem("ok.jpg", "ok-bytes");
    const badItem = makeItem("bad.jpg", "bad-bytes");

    vi.mocked(api.checkHashes).mockResolvedValue({ existing: [] });
    vi.mocked(api.initUpload)
      .mockResolvedValueOnce({
        status: "upload",
        id: "id-ok",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        thumb: { url: "https://r2.test/t", headers: {} },
        original: { url: "https://r2.test/o", headers: {} },
      })
      .mockRejectedValueOnce(new Error("Error de red temporal"));
    vi.mocked(api.completeUpload).mockResolvedValue({ id: "id-ok", status: "ready" });

    const report = await runTakeoutImport([okItem, badItem]);

    expect(report.imported).toBe(1);
    expect(report.failed).toHaveLength(1);
    expect(report.failed[0].item.name).toBe("bad.jpg");
    expect(report.failed[0].reason).toContain("Error de red temporal");
  });
});
