import { describe, expect, it } from "vitest";
import { fromWallClockUtc } from "../lib/wall-clock";
import { type VerifyActual, type VerifyExpected, verifyRestoredItem } from "./verify";

const baseTakenAt = Date.UTC(2026, 4, 10, 18, 30, 0);

const baseExpected: VerifyExpected = {
  sha256: "abcdef0123456789",
  takenAt: baseTakenAt,
  albumTitle: "Vacaciones",
  isFavorite: true,
  caption: "Playa al atardecer",
};

const baseActual: VerifyActual = {
  dateTaken: fromWallClockUtc(baseTakenAt),
  relativePath: "Pictures/Vacaciones/",
  isFavorite: true,
  description: "Playa al atardecer",
};

describe("verifyRestoredItem", () => {
  it("devuelve ok cuando todo coincide (incluso dentro de 2s y sin barra final)", () => {
    const res = verifyRestoredItem(
      baseExpected,
      {
        ...baseActual,
        dateTaken: (baseActual.dateTaken ?? 0) + 1500,
        relativePath: "Pictures/Vacaciones",
        description: "  Playa al atardecer  ",
      },
      "ABCDEF0123456789",
    );
    expect(res).toEqual({ status: "ok", problems: [] });
  });

  it("falla si falta la fila en MediaStore", () => {
    const res = verifyRestoredItem(baseExpected, null, null);
    expect(res.status).toBe("fail");
    expect(res.problems[0]).toContain("No se encontró");
  });

  it("falla si el SHA-256 no coincide", () => {
    const res = verifyRestoredItem(baseExpected, baseActual, "000000");
    expect(res.status).toBe("fail");
    expect(res.problems).toContain("SHA-256 distinto al original");
  });

  it("detecta desfase de zona horaria cuando la diferencia es múltiplo de 30 min", () => {
    const res = verifyRestoredItem(
      baseExpected,
      { ...baseActual, dateTaken: (baseActual.dateTaken ?? 0) + 6 * 3600 * 1000 },
      baseExpected.sha256,
    );
    expect(res.status).toBe("fail");
    expect(res.problems[0]).toContain("desfase de zona horaria");
  });

  it("falla cuando la carpeta no coincide o falta álbum", () => {
    const res = verifyRestoredItem(
      { ...baseExpected, albumTitle: null },
      { ...baseActual, relativePath: "DCIM/Camera/" },
      baseExpected.sha256,
    );
    expect(res.status).toBe("fail");
    expect(res.problems[0]).toContain("DCIM/Restaurado/");
  });

  it("falla si favorito difiere, pero ignora cuando MediaStore devuelve null (API < 30)", () => {
    expect(
      verifyRestoredItem(baseExpected, { ...baseActual, isFavorite: false }, baseExpected.sha256)
        .status,
    ).toBe("fail");
    expect(
      verifyRestoredItem(baseExpected, { ...baseActual, isFavorite: null }, baseExpected.sha256)
        .status,
    ).toBe("ok");
  });

  it("marca warn (no fail) si solo cambia la descripción", () => {
    const res = verifyRestoredItem(
      baseExpected,
      { ...baseActual, description: null },
      baseExpected.sha256,
    );
    expect(res.status).toBe("warn");
    expect(res.problems).toContain("Descripción distinta en MediaStore");
  });
});
