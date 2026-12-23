import { cleanOcrText, looksLikeDocumentText } from "@photos/shared";
import { describe, expect, it } from "vitest";
import {
  buildAnnualRecap,
  detectTrips,
  haversineKm,
  type MemoryMediaRow,
} from "../../../api/src/lib/memories";

function makeRow(
  overrides: Partial<MemoryMediaRow> & { id: string; dateGroup: string },
): MemoryMediaRow {
  const takenAt = Date.parse(`${overrides.dateGroup}T12:00:00Z`);
  return {
    sha256: overrides.id.padEnd(64, "0"),
    mediaType: "photo",
    takenAt,
    width: 1920,
    height: 1080,
    durationMs: null,
    isFavorite: false,
    isScreenshot: false,
    isDocument: false,
    thumbhash: "AQAAAA==",
    r2KeyThumb: `users/u1/thumbs/${overrides.id}.webp`,
    fileSize: 1_000_000,
    latitude: null,
    longitude: null,
    city: null,
    country: null,
    cameraMake: null,
    cameraModel: null,
    ...overrides,
  };
}

describe("detectTrips y buildAnnualRecap", () => {
  it("calcula distancia Haversine aproximada entre CDMX y Cancún", () => {
    const km = haversineKm(19.4326, -99.1332, 21.1619, -86.8515);
    expect(km).toBeGreaterThan(1250);
    expect(km).toBeLessThan(1350);
  });

  it("infiere la ciudad habitual y detecta viajes fuera de casa", () => {
    const rows: MemoryMediaRow[] = [
      // Casa: CDMX en 5 días distintos
      makeRow({
        id: "h1",
        dateGroup: "2025-01-05",
        latitude: 19.43,
        longitude: -99.13,
        city: "Ciudad de México",
        country: "México",
      }),
      makeRow({
        id: "h2",
        dateGroup: "2025-02-10",
        latitude: 19.44,
        longitude: -99.14,
        city: "Ciudad de México",
        country: "México",
      }),
      makeRow({
        id: "h3",
        dateGroup: "2025-03-15",
        latitude: 19.42,
        longitude: -99.12,
        city: "Ciudad de México",
        country: "México",
      }),
      makeRow({
        id: "h4",
        dateGroup: "2025-04-20",
        latitude: 19.43,
        longitude: -99.15,
        city: "Ciudad de México",
        country: "México",
      }),
      makeRow({
        id: "h5",
        dateGroup: "2025-09-01",
        latitude: 19.43,
        longitude: -99.13,
        city: "Ciudad de México",
        country: "México",
      }),
      // Viaje a Cancún (4 fotos en 3 días)
      makeRow({
        id: "t1",
        dateGroup: "2025-07-10",
        latitude: 21.16,
        longitude: -86.85,
        city: "Cancún",
        country: "México",
      }),
      makeRow({
        id: "t2",
        dateGroup: "2025-07-11",
        latitude: 21.15,
        longitude: -86.84,
        city: "Cancún",
        country: "México",
        isFavorite: true,
      }),
      makeRow({
        id: "t3",
        dateGroup: "2025-07-12",
        latitude: 20.62,
        longitude: -87.07,
        city: "Playa del Carmen",
        country: "México",
      }),
      makeRow({
        id: "t4",
        dateGroup: "2025-07-12",
        latitude: 21.16,
        longitude: -86.85,
        city: "Cancún",
        country: "México",
        mediaType: "video",
      }),
    ];

    const { homeCity, trips } = detectTrips(rows);
    expect(homeCity).toBe("Ciudad de México");
    expect(trips).toHaveLength(1);
    expect(trips[0].title).toBe("Cancún y Playa del Carmen");
    expect(trips[0].startDate).toBe("2025-07-10");
    expect(trips[0].endDate).toBe("2025-07-12");
    expect(trips[0].durationDays).toBe(3);
    expect(trips[0].photoCount).toBe(3);
    expect(trips[0].videoCount).toBe(1);
    expect(trips[0].cover.id).toBe("t2"); // prioriza favorito
  });

  it("construye el recap anual con estadísticas, cámaras y highlights", () => {
    const rows: MemoryMediaRow[] = [
      makeRow({
        id: "a1",
        dateGroup: "2025-02-01",
        city: "Madrid",
        country: "España",
        cameraMake: "Canon",
        cameraModel: "EOS R6",
        isFavorite: true,
        fileSize: 4_000_000,
      }),
      makeRow({
        id: "a2",
        dateGroup: "2025-07-15",
        city: "Cancún",
        country: "México",
        cameraMake: "Canon",
        cameraModel: "EOS R6",
        fileSize: 2_000_000,
      }),
      makeRow({
        id: "a3",
        dateGroup: "2025-07-16",
        city: "Cancún",
        country: "México",
        mediaType: "video",
        fileSize: 60_000_000,
      }),
      makeRow({ id: "a4", dateGroup: "2025-07-17", isScreenshot: true, fileSize: 500_000 }),
    ];

    const recap = buildAnnualRecap(rows, 2025);
    expect(recap.totalPhotos).toBe(3);
    expect(recap.totalVideos).toBe(1);
    expect(recap.favoritesCount).toBe(1);
    expect(recap.countriesCount).toBe(2);
    expect(recap.busiestMonth).toEqual({ month: "2025-07", count: 3 });
    expect(recap.topCities[0]).toEqual({ city: "Cancún", country: "México", count: 2 });
    expect(recap.topCameras[0]).toEqual({ name: "Canon EOS R6", count: 2 });
    // Excluye capturas de los highlights cuando hay fotos normales
    expect(recap.highlights.map((h) => h.id)).not.toContain("a4");
  });
});

describe("OCR sanitization y detección de documentos", () => {
  it("limpia fences markdown y descarta respuestas vacías", () => {
    expect(cleanOcrText("SIN TEXTO.")).toBeNull();
    expect(cleanOcrText("No hay texto visible en la imagen")).toBeNull();
    expect(cleanOcrText("```\nRecibo de luz\nTotal: $450.00\n```")).toBe(
      "Recibo de luz\nTotal: $450.00",
    );
  });

  it("detecta recibos, boletos de vuelo e IBAN como documentos", () => {
    expect(looksLikeDocumentText("IBAN: ES91 2100 0418 4502 0005 1332")).toBe(true);
    expect(looksLikeDocumentText("Pase de abordar Vuelo AM402 Asiento 14A")).toBe(true);
    expect(looksLikeDocumentText("Recibo de pago Subtotal $120.00")).toBe(true);
    expect(looksLikeDocumentText("Hola amigos nos vemos mañana")).toBe(false);
  });
});
