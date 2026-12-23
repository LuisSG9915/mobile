import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getDb } from "../src/db/client";
import { media } from "../src/db/schema";
import { authed, createUser, j, sha } from "./helpers";

describe("búsqueda natural, viajes, recap anual y OCR", () => {
  it("filtra con lenguaje natural ('playa 2023', 'videos >50 MB', 'Canon') y texto OCR ('IBAN')", async () => {
    const { cookie, userId } = await createUser();
    const db = getDb(env.DB);
    const now = Date.now();

    const idBeach = crypto.randomUUID();
    const idVideo = crypto.randomUUID();
    const idReceipt = crypto.randomUUID();

    await db.insert(media).values([
      {
        id: idBeach,
        userId,
        sha256: sha(`${userId}-beach`),
        mediaType: "photo",
        mimeType: "image/jpeg",
        ext: "jpg",
        takenAt: Date.parse("2023-07-15T12:00:00Z"),
        dateGroup: "2023-07-15",
        width: 1920,
        height: 1080,
        thumbhash: "AQAAAA==",
        r2KeyOriginal: `users/${userId}/originals/beach.jpg`,
        r2KeyThumb: `users/${userId}/thumbs/beach.webp`,
        fileSize: 3_000_000,
        thumbSize: 12_000,
        status: "ready",
        caption: "Atardecer en la playa",
        cameraMake: "Canon",
        cameraModel: "EOS R6",
        createdAt: now,
        updatedAt: now,
      },
      {
        id: idVideo,
        userId,
        sha256: sha(`${userId}-vid`),
        mediaType: "video",
        mimeType: "video/mp4",
        ext: "mp4",
        takenAt: Date.parse("2025-05-01T12:00:00Z"),
        dateGroup: "2025-05-01",
        width: 1920,
        height: 1080,
        durationMs: 60_000,
        thumbhash: "AQAAAA==",
        r2KeyOriginal: `users/${userId}/originals/vid.mp4`,
        r2KeyThumb: `users/${userId}/thumbs/vid.webp`,
        fileSize: 65_000_000,
        thumbSize: 15_000,
        status: "ready",
        caption: "Recorrido en bici",
        createdAt: now,
        updatedAt: now,
      },
      {
        id: idReceipt,
        userId,
        sha256: sha(`${userId}-rec`),
        mediaType: "photo",
        mimeType: "image/png",
        ext: "png",
        takenAt: Date.parse("2025-08-10T12:00:00Z"),
        dateGroup: "2025-08-10",
        width: 1170,
        height: 2532,
        thumbhash: "AQAAAA==",
        r2KeyOriginal: `users/${userId}/originals/rec.png`,
        r2KeyThumb: `users/${userId}/thumbs/rec.webp`,
        fileSize: 800_000,
        thumbSize: 10_000,
        status: "ready",
        isScreenshot: true,
        isDocument: true,
        ocrText: "Recibo transferencia IBAN ES9121000418450200051332 vuelo AM402",
        ocrProcessedAt: now,
        createdAt: now,
        updatedAt: now,
      },
    ]);

    const r1 = await SELF.fetch(
      `http://localhost/v1/search?q=${encodeURIComponent("playa 2023")}`,
      authed(cookie),
    );
    expect(r1.status).toBe(200);
    const d1 = await j(r1);
    expect(d1.items.map((i: { id: string }) => i.id)).toEqual([idBeach]);

    const r2 = await SELF.fetch(
      `http://localhost/v1/search?q=${encodeURIComponent("videos >50 MB")}`,
      authed(cookie),
    );
    expect(r2.status).toBe(200);
    const d2 = await j(r2);
    expect(d2.items.map((i: { id: string }) => i.id)).toEqual([idVideo]);

    const r3 = await SELF.fetch(
      `http://localhost/v1/search?q=${encodeURIComponent("Canon")}`,
      authed(cookie),
    );
    expect(r3.status).toBe(200);
    const d3 = await j(r3);
    expect(d3.items.map((i: { id: string }) => i.id)).toEqual([idBeach]);

    const r4 = await SELF.fetch(
      `http://localhost/v1/search?q=${encodeURIComponent("IBAN")}`,
      authed(cookie),
    );
    expect(r4.status).toBe(200);
    const d4 = await j(r4);
    expect(d4.items.map((i: { id: string }) => i.id)).toEqual([idReceipt]);
  });

  it("expone /v1/timeline/trips y /v1/timeline/recap", async () => {
    const { cookie, userId } = await createUser();
    const db = getDb(env.DB);
    const now = Date.now();

    const rows = [
      // Casa (CDMX)
      {
        id: crypto.randomUUID(),
        dateGroup: "2025-01-05",
        lat: 19.43,
        lng: -99.13,
        city: "Ciudad de México",
        country: "México",
      },
      {
        id: crypto.randomUUID(),
        dateGroup: "2025-02-10",
        lat: 19.44,
        lng: -99.14,
        city: "Ciudad de México",
        country: "México",
      },
      {
        id: crypto.randomUUID(),
        dateGroup: "2025-03-15",
        lat: 19.42,
        lng: -99.12,
        city: "Ciudad de México",
        country: "México",
      },
      {
        id: crypto.randomUUID(),
        dateGroup: "2025-04-20",
        lat: 19.43,
        lng: -99.15,
        city: "Ciudad de México",
        country: "México",
      },
      // Viaje (Cancún)
      {
        id: crypto.randomUUID(),
        dateGroup: "2025-07-10",
        lat: 21.16,
        lng: -86.85,
        city: "Cancún",
        country: "México",
      },
      {
        id: crypto.randomUUID(),
        dateGroup: "2025-07-11",
        lat: 21.15,
        lng: -86.84,
        city: "Cancún",
        country: "México",
      },
      {
        id: crypto.randomUUID(),
        dateGroup: "2025-07-12",
        lat: 21.16,
        lng: -86.85,
        city: "Cancún",
        country: "México",
      },
    ];

    // D1 limita ~100 variables por query: se inserta en lotes pequeños.
    const batch = <T>(items: T[], size: number) =>
      Array.from({ length: Math.ceil(items.length / size) }, (_, i) =>
        items.slice(i * size, (i + 1) * size),
      );
    for (const chunk of batch(
      rows.map((r, idx) => ({
        id: r.id,
        userId,
        sha256: sha(`${userId}-trip-${idx}`),
        mediaType: "photo" as const,
        mimeType: "image/jpeg",
        ext: "jpg",
        takenAt: Date.parse(`${r.dateGroup}T12:00:00Z`),
        dateGroup: r.dateGroup,
        latitude: r.lat,
        longitude: r.lng,
        city: r.city,
        country: r.country,
        width: 1920,
        height: 1080,
        thumbhash: "AQAAAA==",
        r2KeyOriginal: `users/${userId}/originals/t-${idx}.jpg`,
        r2KeyThumb: `users/${userId}/thumbs/t-${idx}.webp`,
        fileSize: 2_000_000,
        thumbSize: 10_000,
        status: "ready" as const,
        createdAt: now,
        updatedAt: now,
      })),
      3,
    )) {
      await db.insert(media).values(chunk);
    }

    const tripsRes = await SELF.fetch("http://localhost/v1/timeline/trips", authed(cookie));
    expect(tripsRes.status).toBe(200);
    const tripsData = await j(tripsRes);
    expect(tripsData.homeCity).toBe("Ciudad de México");
    expect(tripsData.trips).toHaveLength(1);
    expect(tripsData.trips[0].title).toBe("Cancún");

    const recapRes = await SELF.fetch(
      "http://localhost/v1/timeline/recap?year=2025",
      authed(cookie),
    );
    expect(recapRes.status).toBe(200);
    const recapData = await j(recapRes);
    expect(recapData.year).toBe(2025);
    expect(recapData.totalPhotos).toBe(7);
    expect(recapData.tripsCount).toBe(1);
  });
});
