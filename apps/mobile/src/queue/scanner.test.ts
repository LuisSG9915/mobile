import { beforeEach, describe, expect, it, vi } from "vitest";
import { toWallClockUtc } from "../lib/wall-clock";

const mockGetPermissionsAsync = vi.fn();
const mockGetAssetsAsync = vi.fn();
let mockLastScanTs = 0;
const mockSetLastScanTs = vi.fn((ts: number) => {
  mockLastScanTs = ts;
});
const mockEnqueueAssetsBatch = vi.fn();
const mockLibraryEmit = vi.fn();

vi.mock("expo-media-library/legacy", () => ({
  MediaType: { photo: "photo", video: "video" },
  SortBy: { creationTime: "creationTime", modificationTime: "modificationTime" },
  getPermissionsAsync: (...args: unknown[]) => mockGetPermissionsAsync(...args),
  getAssetsAsync: (...args: unknown[]) => mockGetAssetsAsync(...args),
}));

const mockClearQueue = vi.fn();
const mockPruneQueueExcept = vi.fn();
const mockCancelQueue = vi.fn();
const mockRetryFailed = vi.fn();
const mockKv = new Map<string, string>();
const ACCESS_KEY = "scan_media_access:anon";

vi.mock("./db", () => ({
  getActiveUserId: () => null,
  kvGet: (key: string) => mockKv.get(key) ?? null,
  kvSet: (key: string, value: string) => void mockKv.set(key, value),
  getLastScanTs: () => mockLastScanTs,
  setLastScanTs: (ts: number) => mockSetLastScanTs(ts),
  enqueueAssetsBatch: (batch: unknown[]) => mockEnqueueAssetsBatch(batch),
  clearQueue: () => mockClearQueue(),
  retryFailed: () => mockRetryFailed(),
  pruneQueueExcept: (...args: unknown[]) => mockPruneQueueExcept(...args),
}));

vi.mock("../restore/link", () => ({ repairRestoredLinks: () => 0 }));

vi.mock("./processor", () => ({
  cancelQueue: () => mockCancelQueue(),
}));

vi.mock("../lib/events", () => ({
  useLibraryEvents: {
    getState: () => ({ emit: mockLibraryEmit }),
  },
}));

let mockSettings = { includeVideos: true, syncedAlbumIds: null as string[] | null };

vi.mock("../lib/store", () => ({
  useSettings: {
    getState: () => mockSettings,
  },
}));

// Importar explícitamente scanner.ts para evitar que vitest resuelva scanner.web.ts
async function importNativeScanner() {
  vi.resetModules();
  // @ts-expect-error -- import nativo explícito
  return await import("./scanner.ts");
}

describe("scanLibrary (nativo incremental / delta)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockKv.clear();
    mockKv.set(ACCESS_KEY, "all");
    mockSettings = { includeVideos: true, syncedAlbumIds: null };
    mockLastScanTs = 0;
    mockGetPermissionsAsync.mockResolvedValue({ granted: true });
    mockGetAssetsAsync.mockResolvedValue({
      assets: [],
      hasNextPage: false,
    });
  });

  it("devuelve { added: 0, skipped: 0 } si los permisos no fueron otorgados", async () => {
    mockGetPermissionsAsync.mockResolvedValue({ granted: false });
    const { scanLibrary } = await importNativeScanner();
    const result = await scanLibrary();

    expect(result).toEqual({ added: 0, skipped: 0 });
    expect(mockGetAssetsAsync).not.toHaveBeenCalled();
  });

  it("en el primer escaneo (lastScan == 0) no incluye createdAfter (escaneo completo)", async () => {
    mockLastScanTs = 0;
    const { scanLibrary } = await importNativeScanner();
    await scanLibrary();

    expect(mockGetAssetsAsync).toHaveBeenCalledWith(
      expect.not.objectContaining({ createdAfter: expect.anything() }),
    );
    expect(mockSetLastScanTs).toHaveBeenCalled();
    expect(mockLibraryEmit).toHaveBeenCalled();
  });

  it("en escaneo subsiguiente usa createdAfter = lastScan - 24 horas", async () => {
    const fixedScanTs = 1_700_000_000_000;
    mockLastScanTs = fixedScanTs;
    const { scanLibrary } = await importNativeScanner();
    await scanLibrary();

    const expectedCreatedAfter = fixedScanTs - 24 * 60 * 60 * 1000;
    expect(mockGetAssetsAsync).toHaveBeenCalledWith(
      expect.objectContaining({ createdAfter: expectedCreatedAfter }),
    );
  });

  it("con forceScan: true omite createdAfter incluso habiendo escaneo previo", async () => {
    mockLastScanTs = 1_700_000_000_000;
    const { scanLibrary } = await importNativeScanner();
    await scanLibrary({ forceScan: true });

    expect(mockGetAssetsAsync).toHaveBeenCalledWith(
      expect.not.objectContaining({ createdAfter: expect.anything() }),
    );
  });

  it("filtra extensiones no soportadas y normaliza creationTime", async () => {
    mockGetAssetsAsync.mockResolvedValue({
      assets: [
        {
          id: "1",
          uri: "file:///test1.jpg",
          filename: "test1.jpg",
          mediaType: "photo",
          creationTime: 1700000000, // en segundos
        },
        {
          id: "2",
          uri: "file:///test2.raw",
          filename: "test2.raw",
          mediaType: "photo",
          creationTime: 1700000000,
        },
      ],
      hasNextPage: false,
    });

    const { scanLibrary } = await importNativeScanner();
    const result = await scanLibrary();

    expect(result).toEqual({ added: 1, skipped: 1 });
    expect(mockEnqueueAssetsBatch).toHaveBeenCalledWith([
      {
        id: "1",
        uri: "file:///test1.jpg",
        filename: "test1.jpg",
        mediaType: "photo",
        // Epoch del sistema → hora de pared (convención de takenAt, ver lib/wall-clock.ts).
        creationTime: toWallClockUtc(1700000000 * 1000),
      },
    ]);
  });

  it("usa la fecha del nombre de archivo aunque MediaStore tenga fecha de copia", async () => {
    mockGetAssetsAsync.mockResolvedValue({
      assets: [
        {
          id: "3",
          uri: "file:///vid.mp4",
          filename: "VID_20261031_163843.mp4",
          mediaType: "video",
          creationTime: Date.UTC(2026, 11, 14, 16, 17),
        },
      ],
      hasNextPage: false,
    });

    const { scanLibrary } = await importNativeScanner();
    await scanLibrary();

    expect(mockEnqueueAssetsBatch).toHaveBeenCalledWith([
      expect.objectContaining({
        id: "3",
        creationTime: Date.UTC(2026, 9, 31, 16, 38, 43),
      }),
    ]);
  });

  it("si syncedAlbumIds es un arreglo vacío, no escanea nada, cancela la cola, la limpia y retorna { added: 0, skipped: 0 }", async () => {
    mockSettings = { includeVideos: true, syncedAlbumIds: [] };
    const { scanLibrary } = await importNativeScanner();
    const result = await scanLibrary();

    expect(result).toEqual({ added: 0, skipped: 0 });
    expect(mockGetAssetsAsync).not.toHaveBeenCalled();
    expect(mockCancelQueue).toHaveBeenCalled();
    expect(mockClearQueue).toHaveBeenCalled();
  });

  it("si syncedAlbumIds tiene álbumes configurados, escanea únicamente esos álbumes y poda si forceScan", async () => {
    mockSettings = { includeVideos: true, syncedAlbumIds: ["alb-camara", "alb-favoritos"] };
    const { scanLibrary } = await importNativeScanner();
    await scanLibrary({ forceScan: true });

    expect(mockGetAssetsAsync).toHaveBeenCalledTimes(2);
    expect(mockGetAssetsAsync).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ album: "alb-camara" }),
    );
    expect(mockGetAssetsAsync).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ album: "alb-favoritos" }),
    );
    expect(mockPruneQueueExcept).toHaveBeenCalled();
  });

  it("en escaneo incremental descubre fotos sin EXIF (datetaken NULL en Android) vía modificationTime y corta al salir de la ventana", async () => {
    const fixedScanTs = 1_700_100_000_000;
    mockLastScanTs = fixedScanTs;
    const cutoff = fixedScanTs - 24 * 60 * 60 * 1000;

    mockGetAssetsAsync
      // 1ª llamada: createdAfter (DATE_TAKEN > cutoff) devuelve vacío porque datetaken es NULL
      .mockResolvedValueOnce({ assets: [], hasNextPage: false })
      // 2ª llamada: DATE_MODIFIED DESC devuelve una foto reciente sin EXIF y una antigua (< cutoff)
      .mockResolvedValueOnce({
        assets: [
          {
            id: "wa-1",
            uri: "file:///IMG-20261215-WA0001.jpg",
            filename: "IMG-20261215-WA0001.jpg",
            mediaType: "photo",
            creationTime: 0,
            modificationTime: Math.floor((fixedScanTs - 60_000) / 1000), // en segundos, dentro de ventana
          },
          {
            id: "old-1",
            uri: "file:///old.jpg",
            filename: "old.jpg",
            mediaType: "photo",
            creationTime: 0,
            modificationTime: Math.floor((cutoff - 3_600_000) / 1000), // fuera de ventana -> corta paginación
          },
        ],
        hasNextPage: true,
        endCursor: "200",
      });

    const { scanLibrary } = await importNativeScanner();
    const res = await scanLibrary();

    expect(res).toEqual({ added: 1, skipped: 0 });
    expect(mockGetAssetsAsync).toHaveBeenCalledTimes(2);
    expect(mockEnqueueAssetsBatch).toHaveBeenLastCalledWith([
      expect.objectContaining({ id: "wa-1", filename: "IMG-20261215-WA0001.jpg" }),
    ]);
  });

  describe("acceso parcial a fotos", () => {
    const limited = { granted: true, accessPrivileges: "limited" };

    it("encola lo visible y, al cambiar de álbumes, conserva lo ya respaldado", async () => {
      mockGetPermissionsAsync.mockResolvedValue(limited);
      mockSettings = { includeVideos: true, syncedAlbumIds: ["alb-camara"] };
      mockGetAssetsAsync.mockResolvedValue({
        assets: [
          {
            id: "a1",
            uri: "file:///a1.jpg",
            filename: "a1.jpg",
            mediaType: "photo",
            creationTime: 1_700_000_000_000,
          },
        ],
        hasNextPage: false,
      });
      const { scanLibrary } = await importNativeScanner();
      const res = await scanLibrary({ forceScan: true });

      expect(res.added).toBe(1);
      expect(mockPruneQueueExcept).toHaveBeenCalledWith(new Set(["a1"]), { keepSynced: true });

      mockPruneQueueExcept.mockClear();
      mockGetAssetsAsync.mockClear();
      await scanLibrary();
      expect(mockPruneQueueExcept).not.toHaveBeenCalled();
      // Una foto antigua recién permitida no cabe en la ventana incremental.
      expect(mockGetAssetsAsync.mock.calls[0][0]).not.toHaveProperty("createdAfter");
      expect(mockKv.get(ACCESS_KEY)).toBe("limited");
    });

    it("al recuperar el acceso completo recorre toda la biblioteca una sola vez", async () => {
      mockLastScanTs = 1_700_000_000_000;
      mockKv.set(ACCESS_KEY, "limited");
      mockGetPermissionsAsync.mockResolvedValue({ granted: true, accessPrivileges: "all" });
      const { scanLibrary, needsRecoveryScan } = await importNativeScanner();

      expect(await needsRecoveryScan()).toBe(true);
      // La ventana corta del listener de la galería no debe acortar la recuperación.
      await scanLibrary({ incrementalWindowMs: 60_000 });
      expect(mockGetAssetsAsync).toHaveBeenCalledTimes(1);
      expect(mockGetAssetsAsync.mock.calls[0][0]).not.toHaveProperty("createdAfter");

      expect(await needsRecoveryScan()).toBe(false);
      mockGetAssetsAsync.mockClear();
      await scanLibrary();
      // Lo que agotó sus intentos por falta de acceso se reintenta, y solo una vez.
      expect(mockRetryFailed).toHaveBeenCalledTimes(1);
      expect(mockGetAssetsAsync.mock.calls[0][0]).toHaveProperty("createdAfter");
    });

    it("una instalación actualizada (sin acceso guardado) también se recupera", async () => {
      mockLastScanTs = 1_700_000_000_000;
      mockKv.clear();
      const { needsRecoveryScan } = await importNativeScanner();
      expect(await needsRecoveryScan()).toBe(true);
    });

    it("dos escaneos simultáneos no repiten el recorrido completo", async () => {
      mockLastScanTs = 1_700_000_000_000;
      mockKv.set(ACCESS_KEY, "limited");
      const { scanLibrary } = await importNativeScanner();
      await Promise.all([scanLibrary(), scanLibrary()]);
      const queries = mockGetAssetsAsync.mock.calls.map(([q]) => q);
      expect("createdAfter" in queries[0]).toBe(false);
      expect("createdAfter" in queries[1]).toBe(true);
      expect(mockRetryFailed).toHaveBeenCalledTimes(1);
    });

    it("si la recuperación falla a medias, se repite en el siguiente escaneo", async () => {
      mockKv.set(ACCESS_KEY, "limited");
      mockGetAssetsAsync.mockRejectedValueOnce(new Error("MediaStore"));
      const { scanLibrary, needsRecoveryScan } = await importNativeScanner();
      await expect(scanLibrary()).rejects.toThrow("MediaStore");
      expect(await needsRecoveryScan()).toBe(true);
    });

    it("con el permiso denegado anota la pérdida de acceso", async () => {
      mockGetPermissionsAsync.mockResolvedValue({ granted: false });
      const { scanLibrary } = await importNativeScanner();
      await scanLibrary();
      expect(mockKv.get(ACCESS_KEY)).toBe("none");
      expect(mockSetLastScanTs).not.toHaveBeenCalled();
    });
  });
});
