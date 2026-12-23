import { env, SELF } from "cloudflare:test";
import {
  BYTES_PER_GIB,
  computeStorageProjection,
  estimateR2MonthlyCostUsd,
  STORAGE_QUOTA_BYTES,
} from "@photos/shared";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { getDb } from "../src/db/client";
import { media } from "../src/db/schema";
import { authed, createUser, initBody, j } from "./helpers";

describe("modelo de coste R2 y proyección", () => {
  it("aplica 10 GB gratis y 0.015 USD/GB/mes a partir de ahí", () => {
    expect(estimateR2MonthlyCostUsd(0)).toBe(0);
    expect(estimateR2MonthlyCostUsd(10 * BYTES_PER_GIB)).toBe(0);
    expect(estimateR2MonthlyCostUsd(20 * BYTES_PER_GIB)).toBe(0.15);
    expect(estimateR2MonthlyCostUsd(100 * BYTES_PER_GIB)).toBe(1.35);
    expect(estimateR2MonthlyCostUsd(200 * BYTES_PER_GIB)).toBe(2.85);
  });

  it("proyecta 3m/12m, días hasta llenar cuota y aviso de gasto", () => {
    const p = computeStorageProjection({
      usedBytes: 100 * BYTES_PER_GIB,
      maxBytes: 200 * BYTES_PER_GIB,
      last30DaysBytes: 25 * BYTES_PER_GIB,
      budgetAlertUsd: 5,
    });
    expect(p.currentMonthlyUsd).toBe(1.35);
    expect(p.projectedBytes3m).toBe(175 * BYTES_PER_GIB);
    expect(p.projectedBytes12m).toBe(400 * BYTES_PER_GIB);
    expect(p.projected12mMonthlyUsd).toBe(5.85);
    expect(p.daysUntilQuotaFull).toBe(120);
    expect(p.overBudget).toBe(false);
    expect(p.projectedOverBudget).toBe(true);
  });
});

describe("GET /v1/user/storage/breakdown", () => {
  it("devuelve 401 sin sesión", async () => {
    const res = await SELF.fetch("http://localhost/v1/user/storage/breakdown");
    expect(res.status).toBe(401);
  });

  it("desglosa fotos, vídeos, papelera, crecimiento 30d y coste R2", async () => {
    const { cookie, userId: uid } = await createUser();

    const uploadReady = async (overrides: Parameters<typeof initBody>[0]) => {
      const body = initBody(overrides);
      const init = await SELF.fetch(
        "http://localhost/v1/uploads/init",
        authed(cookie, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      expect(init.status).toBe(201);
      const data = await j(init);
      // El API no expone las claves R2: son las canónicas por usuario y sha256.
      await env.BUCKET.put(
        `users/${uid}/originals/${body.sha256}.${body.ext}`,
        new Uint8Array(body.fileSize),
      );
      await env.BUCKET.put(
        `users/${uid}/thumbs/${body.sha256}.webp`,
        new Uint8Array(body.thumbSize),
      );
      const complete = await SELF.fetch(
        `http://localhost/v1/uploads/${data.id}/complete`,
        authed(cookie, { method: "POST" }),
      );
      expect(complete.status).toBe(200);
      return data.id as string;
    };

    // 1. Foto activa reciente (200 KB + 8 KB thumb)
    await uploadReady({ mediaType: "photo", fileSize: 200_000, thumbSize: 8_000 });
    // 2. Vídeo activo antiguo (>30 días) (500 KB + 10 KB thumb)
    const oldVideoId = await uploadReady({
      mediaType: "video",
      mimeType: "video/mp4",
      ext: "mp4",
      fileSize: 500_000,
      thumbSize: 10_000,
    });
    // 3. Foto en papelera (100 KB + 5 KB thumb)
    const trashedId = await uploadReady({
      mediaType: "photo",
      fileSize: 100_000,
      thumbSize: 5_000,
    });

    const db = getDb(env.DB);
    const fortyDaysAgo = Date.now() - 40 * 24 * 60 * 60 * 1000;
    await db.update(media).set({ createdAt: fortyDaysAgo }).where(eq(media.id, oldVideoId));

    const delRes = await SELF.fetch(
      `http://localhost/v1/media/${trashedId}`,
      authed(cookie, { method: "DELETE" }),
    );
    expect(delRes.status).toBe(200);

    const res = await SELF.fetch("http://localhost/v1/user/storage/breakdown", authed(cookie));
    expect(res.status).toBe(200);
    const body = await j(res);

    expect(body.maxBytes).toBe(STORAGE_QUOTA_BYTES);
    expect(body.usedBytes).toBe(208_000 + 510_000 + 105_000);
    expect(body.photos).toEqual({ bytes: 208_000, count: 1 });
    expect(body.videos).toEqual({ bytes: 510_000, count: 1 });
    expect(body.trash).toEqual({ bytes: 105_000, count: 1 });
    expect(body.derivativesBytes).toBe(8_000 + 10_000);
    // Solo los 2 elementos creados en los últimos 30 días cuentan en crecimiento
    expect(body.growth.last30DaysBytes).toBe(208_000 + 105_000);
    expect(body.growth.last30DaysCount).toBe(2);
    expect(body.cost.currentMonthlyUsd).toBe(0);
    expect(body.cost.overBudget).toBe(false);
  });
});
