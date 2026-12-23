import { describe, expect, it } from "vitest";
import type { QueueItem } from "../queue/types";
import { type LocalAsset, mergeGallery, mergeHybridGallery } from "./gallery";

describe("mergeHybridGallery zero-flicker", () => {
  it("conserva el mismo stableKey y displayThumbUri local cuando el item pasa a synced", () => {
    const localAsset = {
      localAssetId: "media-lib-101",
      uri: "file:///storage/emulated/0/DCIM/IMG_101.jpg",
      filename: "IMG_101.jpg",
      mediaType: "photo" as const,
      width: 4000,
      height: 3000,
      durationMs: 0,
      creationTime: 1762900000000,
      sha256: "abc123sha",
    };

    const beforeSync = mergeHybridGallery([{ ...localAsset, queueStatus: "uploading" }], []);
    const afterSync = mergeHybridGallery(
      [{ ...localAsset, queueStatus: "completed" }],
      [
        {
          id: "remote-uuid-999",
          localAssetId: "media-lib-101",
          sha256: "abc123sha",
          filename: "IMG_101.jpg",
          mediaType: "photo",
          width: 4000,
          height: 3000,
          takenAt: 1762900000000,
          thumbUrl: "https://cdn.example.com/thumbs/999.webp",
        },
      ],
    );

    expect(beforeSync).toHaveLength(1);
    expect(afterSync).toHaveLength(1);
    expect(afterSync[0]!.stableKey).toBe(beforeSync[0]!.stableKey);
    expect(afterSync[0]!.displayThumbUri).toBe(localAsset.uri);
    expect(afterSync[0]!.syncState).toBe("synced");
    expect(afterSync[0]!.remoteId).toBe("remote-uuid-999");
  });
});

const localAsset: LocalAsset = {
  id: "local-1",
  uri: "file:///IMG_20261031_163843.jpg",
  mediaType: "photo",
  creationTime: Date.UTC(2026, 9, 31, 16, 38, 43),
  width: 3072,
  height: 4096,
};

function queueItem(state: QueueItem["state"], createdAt: number): QueueItem {
  return {
    asset_id: localAsset.id,
    uri: localAsset.uri,
    filename: "IMG_20261031_163843.jpg",
    media_type: "photo",
    created_at: createdAt,
    state,
    sha256: null,
    remote_id: null,
    attempts: 0,
    last_error: null,
    bytes_total: 0,
    bytes_sent: 0,
    updated_at: createdAt,
  };
}

describe("mergeGallery fechas", () => {
  it("en done usa la fecha local corregida en vez de un created_at viejo de importación", () => {
    const [photo] = mergeGallery({
      localAssets: [localAsset],
      queueItems: [queueItem("done", Date.UTC(2026, 11, 14, 16, 17))],
      remoteItems: [],
    });
    expect(photo?.takenAt).toBe(localAsset.creationTime);
  });

  it("en duplicate (restaurado) conserva el takenAt del manifiesto sobre la fecha de copia local", () => {
    const manifestTakenAt = Date.UTC(2026, 9, 10, 12, 0, 0);
    const [photo] = mergeGallery({
      localAssets: [localAsset],
      queueItems: [queueItem("duplicate", manifestTakenAt)],
      remoteItems: [],
    });
    expect(photo?.takenAt).toBe(manifestTakenAt);
  });
});
