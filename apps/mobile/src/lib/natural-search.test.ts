import { parseNaturalSearchQuery } from "@photos/shared";
import { describe, expect, it } from "vitest";

describe("parseNaturalSearchQuery", () => {
  const fixedNow = new Date("2026-12-14T12:00:00Z");

  it("interpreta 'playa 2023' como texto libre + rango del año", () => {
    const res = parseNaturalSearchQuery("playa 2023", fixedNow);
    expect(res.textQuery).toBe("playa");
    expect(res.dateFrom).toBe("2023-01-01");
    expect(res.dateTo).toBe("2023-12-31");
    expect(res.chips).toContain("Año 2023");
  });

  it("interpreta 'videos >50 MB' como filtro videos + minBytes", () => {
    const res = parseNaturalSearchQuery("videos >50 MB", fixedNow);
    expect(res.filter).toBe("videos");
    expect(res.minBytes).toBe(50_000_000);
    expect(res.textQuery).toBe("");
    expect(res.chips).toEqual(["> 50 MB", "Videos"]);
  });

  it("interpreta 'Canon' como filtro de cámara", () => {
    const res = parseNaturalSearchQuery("Canon", fixedNow);
    expect(res.camera).toBe("Canon");
    expect(res.textQuery).toBe("");
    expect(res.chips).toContain("Cámara: Canon");
  });

  it("interpreta consultas combinadas con mes, cámara, tamaño y texto", () => {
    const res = parseNaturalSearchQuery("fotos julio 2024 Sony menos de 5 MB retrato", fixedNow);
    expect(res.filter).toBe("photos");
    expect(res.dateFrom).toBe("2024-07-01");
    expect(res.dateTo).toBe("2024-07-31");
    expect(res.camera).toBe("Sony");
    expect(res.maxBytes).toBe(5_000_000);
    expect(res.textQuery).toBe("retrato");
  });

  it("interpreta estaciones del año y fechas relativas en español", () => {
    const summer = parseNaturalSearchQuery("verano 2023 vacaciones", fixedNow);
    expect(summer.dateFrom).toBe("2023-06-01");
    expect(summer.dateTo).toBe("2023-08-31");
    expect(summer.textQuery).toBe("vacaciones");

    const lastYear = parseNaturalSearchQuery("año pasado favoritos", fixedNow);
    expect(lastYear.dateFrom).toBe("2025-01-01");
    expect(lastYear.dateTo).toBe("2025-12-31");
    expect(lastYear.filter).toBe("favorites");
    expect(lastYear.textQuery).toBe("");
  });

  it("conserva términos OCR como recibo, vuelo e IBAN como texto libre", () => {
    const res = parseNaturalSearchQuery("capturas recibo vuelo IBAN", fixedNow);
    expect(res.filter).toBe("screenshots");
    expect(res.textQuery).toBe("recibo vuelo IBAN");
  });
});
