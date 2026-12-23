import assert from "node:assert/strict";
import test from "node:test";
import { compareDrill, sanitizeAlbumFolder } from "./restore-drill-compare.mjs";

const makeReportItem = (sha, actualOver = {}) => ({
  remoteId: `rem-${sha.slice(0, 6)}`,
  expected: { sha256: sha },
  actual: {
    sha256: sha,
    dateTaken: 1_710_000_000_000,
    relativePath: "Pictures/Vacaciones/",
    displayName: `restore-${sha.slice(0, 16)}.jpg`,
    isFavorite: true,
    description: "Atardecer",
    ...actualOver,
  },
  status: "ok",
  problems: [],
});

test("sanitizeAlbumFolder coincide con las reglas de plan.ts", () => {
  assert.equal(sanitizeAlbumFolder("  ..Viaje: 2026 / Playa?  .."), "Viaje_ 2026 _ Playa_");
  assert.equal(sanitizeAlbumFolder("...   ..."), "Álbum");
  assert.equal(sanitizeAlbumFolder("x".repeat(100)).length, 80);
});

test("compareDrill pasa en verde cuando sha, fecha, álbum, favorito y descripción coinciden", () => {
  const sha = "a".repeat(64);
  const expected = [
    {
      sha256: sha,
      name: "playa.jpg",
      photoTakenTimeMs: 1_710_000_000_500,
      albums: ["Otros", "Vacaciones"],
      favorite: true,
      description: "Atardecer",
    },
  ];
  const res = compareDrill(expected, { items: [makeReportItem(sha)] });
  assert.equal(res.ok, 1);
  assert.equal(res.warn, 0);
  assert.equal(res.fail, 0);
});

test("compareDrill exige DCIM/Restaurado/ cuando el ítem no tiene álbum", () => {
  const sha = "b".repeat(64);
  const expected = [
    {
      sha256: sha,
      name: "suelta.jpg",
      photoTakenTimeMs: 1_710_000_000_000,
      albums: [],
      favorite: false,
      description: null,
    },
  ];
  const okRes = compareDrill(expected, {
    items: [
      makeReportItem(sha, {
        relativePath: "DCIM/Restaurado",
        isFavorite: false,
        description: null,
      }),
    ],
  });
  assert.equal(okRes.fail, 0);
  assert.equal(okRes.ok, 1);

  const badRes = compareDrill(expected, {
    items: [
      makeReportItem(sha, {
        relativePath: "DCIM/Camera/",
        isFavorite: false,
        description: null,
      }),
    ],
  });
  assert.equal(badRes.fail, 1);
  assert.match(badRes.results[0].problems[0], /DCIM\/Restaurado\//);
});

test("compareDrill detecta faltante, sha distinto, desfase horario y favorito distinto", () => {
  const shaMissing = "c".repeat(64);
  const shaBad = "d".repeat(64);
  const expected = [
    {
      sha256: shaMissing,
      name: "falta.jpg",
      photoTakenTimeMs: 1_710_000_000_000,
      albums: [],
      favorite: false,
      description: null,
    },
    {
      sha256: shaBad,
      name: "mala.jpg",
      photoTakenTimeMs: 1_710_000_000_000,
      albums: ["Vacaciones"],
      favorite: true,
      description: "Nota",
    },
  ];
  const res = compareDrill(expected, {
    items: [
      makeReportItem(shaBad, {
        sha256: "0".repeat(64),
        dateTaken: 1_710_000_000_000 + 6 * 3600 * 1000,
        isFavorite: false,
      }),
    ],
  });
  assert.equal(res.fail, 2);
  assert.match(res.results[0].problems[0], /Falta/);
  assert.ok(res.results[1].problems.some((p) => p.includes("SHA-256")));
  assert.ok(res.results[1].problems.some((p) => p.includes("desfase horario")));
  assert.ok(res.results[1].problems.some((p) => p.includes("favorito")));
});

test("compareDrill marca WARN (sin FAIL) cuando solo difiere la descripción", () => {
  const sha = "e".repeat(64);
  const expected = [
    {
      sha256: sha,
      name: "desc.jpg",
      photoTakenTimeMs: 1_710_000_000_000,
      albums: ["Vacaciones"],
      favorite: true,
      description: "Texto esperado",
    },
  ];
  const res = compareDrill(expected, {
    items: [makeReportItem(sha, { description: null })],
  });
  assert.equal(res.fail, 0);
  assert.equal(res.warn, 1);
  assert.equal(res.results[0].status, "warn");
});
