import { describe, expect, it } from "vitest";
import type { GalleryRow } from "./gallery";
import {
  buildGridGeometry,
  buildTimelineLayoutIndex,
  computeGridMetrics,
  findRowIndexAtOffset,
  hitTestPhoto,
  photoOffset,
} from "./grid-geometry";

describe("grid-geometry & FastScrubber index", () => {
  it("localiza la fila exacta mediante búsqueda binaria en O(log N)", () => {
    const metrics = computeGridMetrics(360, 3, 2, 44);
    const items = Array.from({ length: 7 }, (_, i) => ({
      id: `id-${i}`,
      stableKey: `key-${i}`,
      filename: `IMG_${i}.jpg`,
      mediaType: "photo" as const,
      width: 100,
      height: 100,
      durationMs: 0,
      timestamp: Date.UTC(2026, 10, 12, 12, 0, i),
      displayThumbUri: `file:///${i}.jpg`,
      syncState: "synced" as const,
      isFavorite: false,
    }));

    const index = buildTimelineLayoutIndex(items, metrics);
    expect(index.rows).toHaveLength(4);
    expect(findRowIndexAtOffset(index, 10)).toBe(0);
    expect(findRowIndexAtOffset(index, 50)).toBe(1);
    expect(findRowIndexAtOffset(index, index.totalHeight - 5)).toBe(3);
  });
});

describe("photoOffset", () => {
  const photo = (key: string) => ({ type: "photo", key }) as unknown as GalleryRow;
  const header = (key: string) => ({ type: "header", key }) as unknown as GalleryRow;
  const rows = [
    header("h1"),
    photo("a"),
    photo("b"),
    photo("c"),
    photo("d"),
    header("h2"),
    photo("e"),
  ];

  it("es la inversa del hit-test para todas las fotos", () => {
    const geom = buildGridGeometry(rows, 3, 100, 40);
    for (const index of [1, 2, 3, 4, 6]) {
      const at = photoOffset(geom, index, 100);
      expect(at).not.toBeNull();
      if (at) expect(hitTestPhoto(geom, rows, at.x + 50, at.y + 50, 3, 100)).toBe(index);
    }
    expect(photoOffset(geom, 4, 100)).toEqual({ x: 0, y: 140 });
  });

  it("no da posición para encabezados ni filas inexistentes", () => {
    const geom = buildGridGeometry(rows, 3, 100, 40);
    expect(photoOffset(geom, 0, 100)).toBeNull();
    expect(photoOffset(geom, -1, 100)).toBeNull();
  });
});
