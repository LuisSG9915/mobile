import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { runCleanup } from "../src/cron/cleanup";
import { getDb } from "../src/db/client";
import { media, session, systemState, userStorageStats } from "../src/db/schema";
import { abortStaleMultipartUploads } from "../src/lib/s3";
import { createUser, sha } from "./helpers";

const DAY = 24 * 3600 * 1000;

async function seed(userId: string, over: Partial<typeof media.$inferInsert> & { seed: string }) {
  const db = getDb(env.DB);
  const { seed: seedStr, ...rest } = over;
  const s = sha(`${userId.slice(0, 6)}${seedStr}`);
  await db.insert(media).values({
    id: crypto.randomUUID(),
    userId,
    sha256: s,
    mediaType: "photo",
    mimeType: "image/jpeg",
    ext: "jpg",
    takenAt: Date.now(),
    width: 4000,
    height: 3000,
    thumbhash: "AQAAAA==",
    r2KeyOriginal: `users/${userId}/originals/${s}.jpg`,
    r2KeyThumb: `users/${userId}/thumbs/${s}.webp`,
    fileSize: 1_000,
    thumbSize: 500,
    status: "ready",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...rest,
  });
  return s;
}

describe("cron cleanup", () => {
  it("purga pending inactivos >24h (por updated_at) y respeta los activos", async () => {
    const { userId } = await createUser();
    const oldSha = await seed(userId, {
      seed: "oldp",
      status: "pending",
      createdAt: Date.now() - 25 * 3600 * 1000,
      updatedAt: Date.now() - 25 * 3600 * 1000,
    });
    const newSha = await seed(userId, { seed: "newp", status: "pending" });
    await env.BUCKET.put(`users/${userId}/originals/${oldSha}.jpg`, "x");
    await env.BUCKET.put(`users/${userId}/thumbs/${oldSha}.webp`, "x");
    await env.BUCKET.put(`users/${userId}/originals/${newSha}.jpg`, "x");

    await runCleanup(env);

    const db = getDb(env.DB);
    const rows = await db.select().from(media).where(eq(media.userId, userId)).all();
    expect(rows.length).toBe(1);
    expect(rows[0].sha256).toBe(newSha);
    expect(await env.BUCKET.head(`users/${userId}/originals/${oldSha}.jpg`)).toBeNull();
    expect(await env.BUCKET.head(`users/${userId}/originals/${newSha}.jpg`)).not.toBeNull();
  });

  it("purga más de 100 pending obsoletos en una pasada (límite de parámetros D1)", async () => {
    const { userId } = await createUser();
    const TOTAL = 150;
    const stale = Date.now() - 25 * 3600 * 1000;
    for (let i = 0; i < TOTAL; i++) {
      await seed(userId, {
        seed: `bulk${String(i).padStart(3, "0")}`,
        status: "pending",
        createdAt: stale,
        updatedAt: stale,
      });
    }

    await runCleanup(env);

    const db = getDb(env.DB);
    const rows = await db.select().from(media).where(eq(media.userId, userId)).all();
    expect(rows.length).toBe(0);
  });

  it("NO purga pending con created_at viejo pero updated_at fresco (re-init reciente)", async () => {
    const { userId } = await createUser();
    // La subida se inició hace 2 días pero el cliente re-inició hace 1 h:
    // purgarla borraría los objetos de una subida aún en curso.
    const reinitSha = await seed(userId, {
      seed: "reinit",
      status: "pending",
      createdAt: Date.now() - 2 * DAY,
      updatedAt: Date.now() - 3600 * 1000,
    });
    await env.BUCKET.put(`users/${userId}/originals/${reinitSha}.jpg`, "x");

    await runCleanup(env);

    const db = getDb(env.DB);
    const rows = await db.select().from(media).where(eq(media.userId, userId)).all();
    expect(rows.length).toBe(1);
    expect(await env.BUCKET.head(`users/${userId}/originals/${reinitSha}.jpg`)).not.toBeNull();
  });

  it("purga definitiva de papelera tras 30 días", async () => {
    const { userId } = await createUser();
    const oldSha = await seed(userId, { seed: "trash", deletedAt: Date.now() - 31 * DAY });
    const freshSha = await seed(userId, { seed: "fresh", deletedAt: Date.now() - 2 * DAY });
    await env.BUCKET.put(`users/${userId}/originals/${oldSha}.jpg`, "x");
    await env.BUCKET.put(`users/${userId}/originals/${freshSha}.jpg`, "x");

    await runCleanup(env);

    const db = getDb(env.DB);
    const rows = await db.select().from(media).where(eq(media.userId, userId)).all();
    expect(rows.length).toBe(1);
    expect(rows[0].sha256).toBe(freshSha);
    expect(await env.BUCKET.head(`users/${userId}/originals/${oldSha}.jpg`)).toBeNull();
    expect(await env.BUCKET.head(`users/${userId}/originals/${freshSha}.jpg`)).not.toBeNull();
  });

  it("la purga de papelera descuenta la cuota (solo medios 'ready')", async () => {
    const { userId } = await createUser();
    const db = getDb(env.DB);
    // 'ready' purgado: fileSize 1_000 + thumbSize 500 = 1_500 contados
    await seed(userId, { seed: "rq", status: "ready", deletedAt: Date.now() - 31 * DAY });
    // 'pending' borrado suave: nunca sumó cuota
    await seed(userId, { seed: "pq", status: "pending", deletedAt: Date.now() - 31 * DAY });
    await db.insert(userStorageStats).values({
      userId,
      usedBytes: 1_500,
      mediaCount: 1,
      updatedAt: Date.now(),
    });

    await runCleanup(env);

    const stats = await db
      .select()
      .from(userStorageStats)
      .where(eq(userStorageStats.userId, userId))
      .get();
    expect(stats?.usedBytes).toBe(0);
    expect(stats?.mediaCount).toBe(0);
  });

  it("purga las sesiones caducadas y conserva las activas", async () => {
    const { userId } = await createUser();
    const db = getDb(env.DB);
    const expiredId = crypto.randomUUID();
    const activeId = crypto.randomUUID();
    await db.insert(session).values([
      {
        id: expiredId,
        userId,
        token: `expired-${expiredId}`,
        expiresAt: new Date(Date.now() - 1000),
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: activeId,
        userId,
        token: `active-${activeId}`,
        expiresAt: new Date(Date.now() + DAY),
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);

    await runCleanup(env);

    const rows = await db.select().from(session).where(eq(session.userId, userId)).all();
    expect(rows.map((r) => r.id)).not.toContain(expiredId);
    expect(rows.map((r) => r.id)).toContain(activeId);
  });

  it("reconcilia user_storage_stats con la suma real de media (corrige drift)", async () => {
    const { userId } = await createUser();
    const db = getDb(env.DB);
    // Contador inflado/erróneo respecto a los 1_500 B reales.
    await seed(userId, { seed: "real1" });
    await db.insert(userStorageStats).values({
      userId,
      usedBytes: 999_999,
      mediaCount: 99,
      updatedAt: Date.now(),
    });

    await runCleanup(env);

    const stats = await db
      .select()
      .from(userStorageStats)
      .where(eq(userStorageStats.userId, userId))
      .get();
    expect(stats?.usedBytes).toBe(1_500);
    expect(stats?.mediaCount).toBe(1);
  });

  it("no borra objetos R2 huérfanos con menos de 24h (subida en vuelo)", async () => {
    const { userId } = await createUser();
    // Objeto sin fila en media: un PUT que acaba de llegar. El barrido solo
    // elimina huérfanos con >24 h para no romper subidas en curso.
    await env.BUCKET.put(`users/${userId}/originals/${sha("huefano")}.jpg`, "x");

    await runCleanup(env);

    expect(await env.BUCKET.head(`users/${userId}/originals/${sha("huefano")}.jpg`)).not.toBeNull();
  });

  it("simula más de 5.000 objetos en R2 y verifica que dos ejecuciones consecutivas avanzan el cursor y eliminan huérfanos del final", async () => {
    const { userId } = await createUser();
    const db = getDb(env.DB);
    const now = Date.now();

    // Clave huérfana ubicada en la página 6 (> 5.000 objetos)
    const orphanKey = `users/${userId}/originals/${sha("orphanend")}.jpg`;
    const deletedKeys: string[] = [];

    // Mock de R2Bucket que simula 6 páginas (5.500 objetos en total)
    const mockList = async (options?: R2ListOptions): Promise<R2Objects> => {
      const cursor = options?.cursor;
      let pageNum = 1;
      if (cursor?.startsWith("cur_")) {
        pageNum = parseInt(cursor.replace("cur_", ""), 10) + 1;
      }

      if (pageNum <= 5) {
        // Páginas 1 a 5: 1.000 objetos cada una (recientes para no ser clasificados como huérfanos)
        const objects: R2Object[] = Array.from(
          { length: 1000 },
          (_, i) =>
            ({
              key: `users/${userId}/originals/p${pageNum}_${i}.jpg`,
              size: 100,
              etag: "etag",
              httpEtag: "etag",
              version: "v1",
              uploaded: new Date(now),
            }) as unknown as R2Object,
        );
        return {
          objects,
          truncated: true,
          cursor: `cur_${pageNum}`,
          delimitedPrefixes: [],
        };
      } else {
        // Página 6: 500 objetos, incluyendo el huérfano con más de 24 horas
        const objects: R2Object[] = Array.from(
          { length: 499 },
          (_, i) =>
            ({
              key: `users/${userId}/originals/p6_${i}.jpg`,
              size: 100,
              etag: "etag",
              httpEtag: "etag",
              version: "v1",
              uploaded: new Date(now),
            }) as unknown as R2Object,
        );
        objects.push({
          key: orphanKey,
          size: 100,
          etag: "etag",
          httpEtag: "etag",
          version: "v1",
          uploaded: new Date(now - 25 * 3600 * 1000), // > 24 horas
        } as unknown as R2Object);
        return {
          objects,
          truncated: false,
          delimitedPrefixes: [],
        };
      }
    };

    const mockDelete = async (keys: string | string[]) => {
      const arr = Array.isArray(keys) ? keys : [keys];
      deletedKeys.push(...arr);
    };

    const customEnv = {
      ...env,
      BUCKET: {
        ...env.BUCKET,
        list: mockList,
        delete: mockDelete,
      } as unknown as R2Bucket,
    };

    // Primera ejecución: debe barrer 5 páginas (5.000 objetos) y persistir 'cur_5'
    await runCleanup(customEnv);

    const stateRow1 = await db
      .select()
      .from(systemState)
      .where(eq(systemState.key, "r2_orphan_sweep_cursor"))
      .get();
    expect(stateRow1?.value).toBe("cur_5");
    expect(deletedKeys).not.toContain(orphanKey);

    // Segunda ejecución: arranca desde 'cur_5', procesa la página 6, elimina el huérfano y pone el cursor en null
    await runCleanup(customEnv);

    const stateRow2 = await db
      .select()
      .from(systemState)
      .where(eq(systemState.key, "r2_orphan_sweep_cursor"))
      .get();
    expect(stateRow2?.value).toBeNull();
    expect(deletedKeys).toContain(orphanKey);
  });

  it("objeto preview (>24h) asociado a media no es eliminado por sweepOrphanObjects y previewSize se reconcilia en cuota", async () => {
    const { userId } = await createUser();
    const db = getDb(env.DB);
    const now = Date.now();

    await seed(userId, {
      seed: "prev_item",
      status: "ready",
      fileSize: 10_000,
      thumbSize: 1_000,
      previewSize: 5_000,
      r2KeyPreview: `users/${userId}/previews/prev_item.webp`,
    });

    const previewKey = `users/${userId}/previews/prev_item.webp`;
    const orphanPreviewKey = `users/${userId}/previews/orphan_prev.webp`;
    const deletedKeys: string[] = [];

    const mockList = async (_options?: R2ListOptions): Promise<R2Objects> => {
      return {
        objects: [
          {
            key: previewKey,
            size: 5_000,
            etag: "etag1",
            httpEtag: "etag1",
            version: "v1",
            uploaded: new Date(now - 25 * 3600 * 1000), // > 24h
          } as unknown as R2Object,
          {
            key: orphanPreviewKey,
            size: 4_000,
            etag: "etag2",
            httpEtag: "etag2",
            version: "v1",
            uploaded: new Date(now - 25 * 3600 * 1000), // > 24h (huérfano)
          } as unknown as R2Object,
        ],
        truncated: false,
        delimitedPrefixes: [],
      };
    };

    const mockDelete = async (keys: string | string[]) => {
      const arr = Array.isArray(keys) ? keys : [keys];
      deletedKeys.push(...arr);
    };

    const customEnv = {
      ...env,
      BUCKET: {
        ...env.BUCKET,
        list: mockList,
        delete: mockDelete,
      } as unknown as R2Bucket,
    };

    await runCleanup(customEnv);

    // El huérfano sí fue eliminado
    expect(deletedKeys).toContain(orphanPreviewKey);
    // La preview válida NO fue eliminada
    expect(deletedKeys).not.toContain(previewKey);

    // Comprobar que previewSize se contabilizó en la reconciliación de cuota
    // fileSize (10_000) + thumbSize (1_000) + previewSize (5_000) = 16_000
    const stats = await db
      .select()
      .from(userStorageStats)
      .where(eq(userStorageStats.userId, userId))
      .get();
    expect(stats?.usedBytes).toBe(16_000);
    expect(stats?.mediaCount).toBe(1);
  });

  it("abortStaleMultipartUploads maneja entornos sin credenciales o fallos de red sin lanzar excepciones", async () => {
    const res = await abortStaleMultipartUploads(env);
    expect(typeof res).toBe("number");
    expect(res).toBe(0);

    const emptyEnv = { ...env, R2_ACCOUNT_ID: "" };
    const resEmpty = await abortStaleMultipartUploads(emptyEnv);
    expect(resEmpty).toBe(0);
  });
});
