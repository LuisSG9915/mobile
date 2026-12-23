import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import {
  autoTagBatchResponseSchema,
  autoTagResponseSchema,
  downloadResponseSchema,
  emptyTrashResponseSchema,
  errorSchema,
  favoriteResponseSchema,
  mediaDetailSchema,
  ocrBatchResponseSchema,
  ocrResponseSchema,
  okSchema,
  presignBatchRequestSchema,
  presignBatchResponseSchema,
  privateMediaResponseSchema,
  setPrivateResponseSchema,
  setPrivateSchema,
  statsSchema,
  trashResponseSchema,
  updateMediaSchema,
} from "@photos/shared";
import { and, desc, eq, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { getDb } from "../db/client";
import { album, albumMedia, media, userStorageStats } from "../db/schema";
import { type AppEnv, defaultStorageQuotaBytes } from "../env";
import { tagMediaItem } from "../lib/ai";
import { aiDailyLimit, consumeAiQuota } from "../lib/ai-quota";
import { decodeCursor, encodeCursor } from "../lib/cursor";
import { ocrMediaItem } from "../lib/ocr";
import { presignGet, presignGetBatch, presignGetDownload } from "../lib/s3";
import { releaseStorageReservation, removeStorageUsage } from "../lib/storage-stats";

export function parseTags(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((t): t is string => typeof t === "string") : [];
  } catch {
    return [];
  }
}

const err = (description: string) => ({
  content: { "application/json": { schema: errorSchema } },
  description,
});

const idParam = z.object({ id: z.string() });

const detailRoute = createRoute({
  method: "get",
  path: "/media/{id}",
  tags: ["media"],
  summary: "Detalle de un elemento",
  request: { params: idParam },
  responses: {
    200: { content: { "application/json": { schema: mediaDetailSchema } }, description: "Detalle" },
    401: err("Sin sesión"),
    404: err("No encontrado"),
  },
});

const patchMediaRoute = createRoute({
  method: "patch",
  path: "/media/{id}",
  tags: ["media"],
  summary: "Actualizar metadatos del elemento (pie de foto / etiquetas)",
  request: {
    params: idParam,
    body: {
      content: { "application/json": { schema: updateMediaSchema } },
    },
  },
  responses: {
    200: {
      content: { "application/json": { schema: mediaDetailSchema } },
      description: "Actualizado",
    },
    400: err("Entrada inválida"),
    401: err("Sin sesión"),
    404: err("No encontrado"),
  },
});

const autoTagRoute = createRoute({
  method: "post",
  path: "/media/{id}/auto-tag",
  tags: ["media"],
  summary: "Generar etiquetas con IA para un elemento",
  description:
    "Analiza la miniatura del elemento con Workers AI y añade etiquetas descriptivas automáticamente.",
  request: { params: idParam },
  responses: {
    200: {
      content: { "application/json": { schema: autoTagResponseSchema } },
      description: "Etiquetas generadas",
    },
    401: err("Sin sesión"),
    404: err("No encontrado"),
    429: err("Demasiadas solicitudes o cuota diaria de IA agotada"),
  },
});

const autoTagBatchRoute = createRoute({
  method: "post",
  path: "/media/auto-tag-batch",
  tags: ["media"],
  summary: "Generar etiquetas con IA en lote para fotos sin etiquetas",
  description:
    "Analiza hasta 15 elementos listos sin etiquetas previas y les asigna etiquetas automáticas.",
  responses: {
    200: {
      content: { "application/json": { schema: autoTagBatchResponseSchema } },
      description: "Lote procesado",
    },
    401: err("Sin sesión"),
    429: err("Demasiadas solicitudes o cuota diaria de IA agotada"),
  },
});

const ocrMediaRoute = createRoute({
  method: "post",
  path: "/media/{id}/ocr",
  tags: ["media"],
  summary: "Extraer texto visible (OCR) de una foto o captura",
  description:
    "Lee la vista previa desde R2 con Cloudflare Workers AI y guarda el texto extraído en D1/FTS5 para buscar recibos, vuelos, IBAN, etc.",
  request: { params: idParam },
  responses: {
    200: {
      content: { "application/json": { schema: ocrResponseSchema } },
      description: "Texto OCR extraído",
    },
    401: err("Sin sesión"),
    404: err("No encontrado"),
    429: err("Demasiadas solicitudes o cuota diaria de IA agotada"),
  },
});

const ocrBatchRoute = createRoute({
  method: "post",
  path: "/media/ocr-batch",
  tags: ["media"],
  summary: "Extraer texto (OCR) en lote para capturas y documentos pendientes",
  description:
    "Procesa hasta 10 capturas de pantalla o documentos listos aún sin escanear con OCR.",
  responses: {
    200: {
      content: { "application/json": { schema: ocrBatchResponseSchema } },
      description: "Lote OCR procesado",
    },
    401: err("Sin sesión"),
    429: err("Demasiadas solicitudes o cuota diaria de IA agotada"),
  },
});

const downloadRoute = createRoute({
  method: "get",
  path: "/media/{id}/download",
  tags: ["media"],
  summary: "Descargar el original",
  description:
    "Devuelve una URL prefirmada GET cuya respuesta llega con Content-Disposition: attachment y nombre de archivo legible (el original nunca pasa por el Worker).",
  request: { params: idParam },
  responses: {
    200: {
      content: { "application/json": { schema: downloadResponseSchema } },
      description: "URL de descarga",
    },
    401: err("Sin sesión"),
    404: err("No encontrado"),
  },
});

const deleteRoute = createRoute({
  method: "delete",
  path: "/media/{id}",
  tags: ["media"],
  summary: "Mover a la papelera (borrado suave)",
  request: { params: idParam },
  responses: {
    200: {
      content: { "application/json": { schema: okSchema } },
      description: "Movido a la papelera",
    },
    401: err("Sin sesión"),
    404: err("No encontrado"),
  },
});

const restoreRoute = createRoute({
  method: "post",
  path: "/media/{id}/restore",
  tags: ["media"],
  summary: "Restaurar desde la papelera",
  request: { params: idParam },
  responses: {
    200: { content: { "application/json": { schema: okSchema } }, description: "Restaurado" },
    401: err("Sin sesión"),
    404: err("No encontrado"),
  },
});

const favoriteRoute = createRoute({
  method: "post",
  path: "/media/{id}/favorite",
  tags: ["media"],
  summary: "Alternar favorito",
  description: "Conmuta is_favorite del elemento; la respuesta trae el estado nuevo.",
  request: { params: idParam },
  responses: {
    200: {
      content: { "application/json": { schema: favoriteResponseSchema } },
      description: "Nuevo estado de favorito",
    },
    401: err("Sin sesión"),
    404: err("No encontrado"),
  },
});

const trashRoute = createRoute({
  method: "get",
  path: "/trash",
  tags: ["media"],
  summary: "Elementos en la papelera",
  description:
    "Elementos con borrado suave, ordenados por fecha de borrado. Se purgan definitivamente a los 30 días.",
  request: {
    query: z.object({
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(200).default(100),
    }),
  },
  responses: {
    200: {
      content: { "application/json": { schema: trashResponseSchema } },
      description: "Elementos en papelera",
    },
    400: err("Cursor inválido"),
    401: err("Sin sesión"),
  },
});

const privateListRoute = createRoute({
  method: "get",
  path: "/private",
  tags: ["media"],
  summary: "Carpeta privada",
  description: "Único listado que incluye los elementos marcados como privados.",
  request: {
    query: z.object({
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(200).default(100),
    }),
  },
  responses: {
    200: {
      content: { "application/json": { schema: privateMediaResponseSchema } },
      description: "Elementos privados",
    },
    400: err("Cursor inválido"),
    401: err("Sin sesión"),
  },
});

const setPrivateRoute = createRoute({
  method: "post",
  path: "/private",
  tags: ["media"],
  summary: "Mover a la carpeta privada o sacar de ella",
  description:
    "Al hacerlo privado se retira de todos los álbumes, incluidos los compartidos por enlace.",
  request: { body: { content: { "application/json": { schema: setPrivateSchema } } } },
  responses: {
    200: {
      content: { "application/json": { schema: setPrivateResponseSchema } },
      description: "Actualizado",
    },
    401: err("Sin sesión"),
  },
});

const emptyTrashRoute = createRoute({
  method: "post",
  path: "/trash/empty",
  tags: ["media"],
  summary: "Vaciar la papelera (purga permanente inmediata)",
  description:
    "Elimina definitivamente elementos en la papelera del usuario en lotes acotados (máx. 250), borrando sus objetos de R2 y liberando su cuota de almacenamiento.",
  responses: {
    200: {
      content: { "application/json": { schema: emptyTrashResponseSchema } },
      description: "Lote de papelera vaciado",
    },
    401: err("Sin sesión"),
  },
});

const statsRoute = createRoute({
  method: "get",
  path: "/stats",
  tags: ["media"],
  summary: "Estadísticas del respaldo",
  responses: {
    200: { content: { "application/json": { schema: statsSchema } }, description: "Estadísticas" },
    401: err("Sin sesión"),
  },
});

const presignBatchRoute = createRoute({
  method: "post",
  path: "/media/presign-batch",
  tags: ["media"],
  summary: "URLs prefirmadas GET en lote",
  description:
    "Firma hasta 100 claves R2 del propio usuario en una sola llamada (elimina el N+1 de presignGet por item del timeline). Solo acepta claves bajo users/{userId}/ — el ownership lo valida el prefijo.",
  request: {
    body: {
      content: {
        "application/json": {
          schema: presignBatchRequestSchema,
        },
      },
      required: true,
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: presignBatchResponseSchema,
        },
      },
      description: "Mapa key → URL prefirmada",
    },
    400: err("Petición inválida"),
    401: err("Sin sesión"),
    403: err("Clave de otro usuario"),
  },
});

export const mediaApp = new OpenAPIHono<AppEnv>()
  .openapi(detailRoute, async (c) => {
    const user = c.get("user");
    const { id } = c.req.valid("param");
    const db = getDb(c.env.DB);
    const row = await db
      .select()
      .from(media)
      .where(and(eq(media.id, id), eq(media.userId, user.id)))
      .get();
    if (row?.status !== "ready") {
      return c.json({ error: "not_found", message: "Elemento no encontrado." }, 404);
    }
    const [thumbUrl, originalUrl, previewUrl] = await Promise.all([
      presignGet(c.env, row.r2KeyThumb),
      presignGet(c.env, row.r2KeyOriginal),
      row.r2KeyPreview ? presignGet(c.env, row.r2KeyPreview) : Promise.resolve(null),
    ]);
    return c.json(
      {
        id: row.id,
        sha256: row.sha256,
        mediaType: row.mediaType,
        takenAt: row.takenAt,
        dateGroup: row.dateGroup,
        width: row.width,
        height: row.height,
        durationMs: row.durationMs,
        isFavorite: row.isFavorite,
        isScreenshot: Boolean(row.isScreenshot),
        isDocument: Boolean(row.isDocument),
        thumbhash: row.thumbhash,
        thumbUrl,
        previewUrl,
        mimeType: row.mimeType,
        ext: row.ext,
        fileSize: row.fileSize,
        latitude: row.latitude,
        longitude: row.longitude,
        cameraMake: row.cameraMake ?? null,
        cameraModel: row.cameraModel ?? null,
        lensModel: row.lensModel ?? null,
        focalLength: row.focalLength ?? null,
        fNumber: row.fNumber ?? null,
        iso: row.iso ?? null,
        exposureTime: row.exposureTime ?? null,
        city: row.city ?? null,
        country: row.country ?? null,
        locationName: row.locationName ?? null,
        caption: row.caption ?? null,
        tags: parseTags(row.tags),
        ocrText: row.ocrText ?? null,
        ocrProcessedAt: row.ocrProcessedAt ?? null,
        createdAt: row.createdAt,
        deletedAt: row.deletedAt,
        originalUrl,
      },
      200,
    );
  })
  .openapi(patchMediaRoute, async (c) => {
    const user = c.get("user");
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const db = getDb(c.env.DB);

    const row = await db
      .select()
      .from(media)
      .where(and(eq(media.id, id), eq(media.userId, user.id)))
      .get();
    if (row?.status !== "ready" || row.deletedAt != null) {
      return c.json({ error: "not_found", message: "Elemento no encontrado." }, 404);
    }

    const updates: Partial<{
      caption: string | null;
      tags: string;
      ocrText: string | null;
      ocrProcessedAt: number;
      updatedAt: number;
    }> = {
      updatedAt: Date.now(),
    };
    if (body.caption !== undefined) {
      updates.caption = body.caption;
    }
    if (body.tags !== undefined) {
      const cleanTags = Array.from(new Set(body.tags.map((t) => t.trim()).filter(Boolean)));
      updates.tags = JSON.stringify(cleanTags);
    }
    if (body.ocrText !== undefined) {
      updates.ocrText = body.ocrText;
      updates.ocrProcessedAt = Date.now();
    }

    await db.update(media).set(updates).where(eq(media.id, id));

    const updatedRow = await db.select().from(media).where(eq(media.id, id)).get();
    if (!updatedRow) {
      return c.json({ error: "not_found", message: "Elemento no encontrado." }, 404);
    }

    const [thumbUrl, originalUrl, previewUrl] = await Promise.all([
      presignGet(c.env, updatedRow.r2KeyThumb),
      presignGet(c.env, updatedRow.r2KeyOriginal),
      updatedRow.r2KeyPreview ? presignGet(c.env, updatedRow.r2KeyPreview) : Promise.resolve(null),
    ]);

    return c.json(
      {
        id: updatedRow.id,
        sha256: updatedRow.sha256,
        mediaType: updatedRow.mediaType,
        takenAt: updatedRow.takenAt,
        dateGroup: updatedRow.dateGroup,
        width: updatedRow.width,
        height: updatedRow.height,
        durationMs: updatedRow.durationMs,
        isFavorite: updatedRow.isFavorite,
        isScreenshot: Boolean(updatedRow.isScreenshot),
        isDocument: Boolean(updatedRow.isDocument),
        thumbhash: updatedRow.thumbhash,
        thumbUrl,
        previewUrl,
        mimeType: updatedRow.mimeType,
        ext: updatedRow.ext,
        fileSize: updatedRow.fileSize,
        latitude: updatedRow.latitude,
        longitude: updatedRow.longitude,
        cameraMake: updatedRow.cameraMake ?? null,
        cameraModel: updatedRow.cameraModel ?? null,
        lensModel: updatedRow.lensModel ?? null,
        focalLength: updatedRow.focalLength ?? null,
        fNumber: updatedRow.fNumber ?? null,
        iso: updatedRow.iso ?? null,
        exposureTime: updatedRow.exposureTime ?? null,
        city: updatedRow.city ?? null,
        country: updatedRow.country ?? null,
        locationName: updatedRow.locationName ?? null,
        caption: updatedRow.caption ?? null,
        tags: parseTags(updatedRow.tags),
        ocrText: updatedRow.ocrText ?? null,
        ocrProcessedAt: updatedRow.ocrProcessedAt ?? null,
        createdAt: updatedRow.createdAt,
        deletedAt: updatedRow.deletedAt,
        originalUrl,
      },
      200,
    );
  })
  .openapi(autoTagRoute, async (c) => {
    const user = c.get("user");
    const { id } = c.req.valid("param");
    const db = getDb(c.env.DB);
    const row = await db
      .select({ id: media.id, status: media.status, deletedAt: media.deletedAt })
      .from(media)
      .where(and(eq(media.id, id), eq(media.userId, user.id)))
      .get();
    if (row?.status !== "ready" || row.deletedAt != null) {
      return c.json({ error: "not_found", message: "Elemento no encontrado." }, 404);
    }
    if (c.env.AI_LIMITER) {
      const { success } = await c.env.AI_LIMITER.limit({ key: `ai:${user.id}` });
      if (!success) {
        return c.json(
          {
            error: "rate_limited",
            message: "Demasiadas solicitudes de etiquetado. Espera un minuto.",
          },
          429,
        );
      }
    }
    const quota = await consumeAiQuota(db, user.id, 1, aiDailyLimit(c.env));
    if (quota.granted === 0) {
      return c.json(
        {
          code: "ai_quota_exceeded",
          error: "ai_quota_exceeded",
          message: `Alcanzaste el límite diario de etiquetado con IA (${quota.limit}). Se reinicia a medianoche UTC.`,
        },
        429,
      );
    }
    const tags = await tagMediaItem(c.env, id, user.id);
    return c.json({ id, tags }, 200);
  })
  .openapi(autoTagBatchRoute, async (c) => {
    const user = c.get("user");
    const db = getDb(c.env.DB);
    const rows = await db
      .select({ id: media.id })
      .from(media)
      .where(
        and(
          eq(media.userId, user.id),
          eq(media.status, "ready"),
          isNull(media.deletedAt),
          eq(media.isPrivate, false),
          or(isNull(media.tags), eq(media.tags, "[]")),
        ),
      )
      .limit(15);
    const items: Array<{ id: string; tags: string[] }> = [];
    if (rows.length === 0) {
      return c.json({ processed: 0, items }, 200);
    }
    if (c.env.AI_LIMITER) {
      const { success } = await c.env.AI_LIMITER.limit({ key: `ai:${user.id}` });
      if (!success) {
        return c.json(
          {
            error: "rate_limited",
            message: "Demasiadas solicitudes de etiquetado. Espera un minuto.",
          },
          429,
        );
      }
    }
    // El lote se recorta a lo que autoriza la cuota diaria: si solo quedan 3
    // elementos, se procesan 3 en vez de rechazar el batch entero.
    const quota = await consumeAiQuota(db, user.id, rows.length, aiDailyLimit(c.env));
    if (quota.granted === 0) {
      return c.json(
        {
          code: "ai_quota_exceeded",
          error: "ai_quota_exceeded",
          message: `Alcanzaste el límite diario de etiquetado con IA (${quota.limit}). Se reinicia a medianoche UTC.`,
        },
        429,
      );
    }
    const targets = rows.slice(0, quota.granted);
    // Concurrencia limitada para no saturar el proveedor de IA.
    const CONCURRENCY = 5;
    for (let i = 0; i < targets.length; i += CONCURRENCY) {
      const chunk = targets.slice(i, i + CONCURRENCY);
      const results = await Promise.all(
        chunk.map(async (r) => ({
          id: r.id,
          tags: await tagMediaItem(c.env, r.id, user.id),
        })),
      );
      items.push(...results);
    }
    return c.json({ processed: items.length, items }, 200);
  })
  .openapi(ocrMediaRoute, async (c) => {
    const user = c.get("user");
    const { id } = c.req.valid("param");
    const db = getDb(c.env.DB);
    const row = await db
      .select({ id: media.id, status: media.status, deletedAt: media.deletedAt })
      .from(media)
      .where(and(eq(media.id, id), eq(media.userId, user.id)))
      .get();
    if (row?.status !== "ready" || row.deletedAt != null) {
      return c.json({ error: "not_found", message: "Elemento no encontrado." }, 404);
    }
    if (c.env.AI_LIMITER) {
      const { success } = await c.env.AI_LIMITER.limit({ key: `ai:${user.id}` });
      if (!success) {
        return c.json(
          {
            error: "rate_limited",
            message: "Demasiadas solicitudes de OCR. Espera un minuto.",
          },
          429,
        );
      }
    }
    const quota = await consumeAiQuota(db, user.id, 1, aiDailyLimit(c.env));
    if (quota.granted === 0) {
      return c.json(
        {
          code: "ai_quota_exceeded",
          error: "ai_quota_exceeded",
          message: `Alcanzaste el límite diario de IA (${quota.limit}). Se reinicia a medianoche UTC.`,
        },
        429,
      );
    }
    const res = await ocrMediaItem(c.env, id, user.id);
    if (!res) {
      return c.json({ error: "not_found", message: "Elemento no encontrado." }, 404);
    }
    return c.json({ id, ...res }, 200);
  })
  .openapi(ocrBatchRoute, async (c) => {
    const user = c.get("user");
    const db = getDb(c.env.DB);
    const rows = await db
      .select({ id: media.id })
      .from(media)
      .where(
        and(
          eq(media.userId, user.id),
          eq(media.status, "ready"),
          eq(media.mediaType, "photo"),
          isNull(media.deletedAt),
          eq(media.isPrivate, false),
          isNull(media.ocrProcessedAt),
          or(eq(media.isScreenshot, true), eq(media.isDocument, true)),
        ),
      )
      .orderBy(desc(media.takenAt))
      .limit(10);

    if (rows.length === 0) {
      return c.json({ processed: 0, items: [] }, 200);
    }
    if (c.env.AI_LIMITER) {
      const { success } = await c.env.AI_LIMITER.limit({ key: `ai:${user.id}` });
      if (!success) {
        return c.json(
          {
            error: "rate_limited",
            message: "Demasiadas solicitudes de OCR. Espera un minuto.",
          },
          429,
        );
      }
    }
    const quota = await consumeAiQuota(db, user.id, rows.length, aiDailyLimit(c.env));
    if (quota.granted === 0) {
      return c.json(
        {
          code: "ai_quota_exceeded",
          error: "ai_quota_exceeded",
          message: `Alcanzaste el límite diario de IA (${quota.limit}). Se reinicia a medianoche UTC.`,
        },
        429,
      );
    }
    const targets = rows.slice(0, quota.granted);
    const items: Array<{
      id: string;
      ocrText: string | null;
      ocrProcessedAt: number;
      isDocument: boolean;
    }> = [];
    for (const r of targets) {
      try {
        const res = await ocrMediaItem(c.env, r.id, user.id);
        if (res) items.push({ id: r.id, ...res });
      } catch (err) {
        console.warn("ocr_batch_item_error", r.id, err);
      }
    }
    return c.json({ processed: items.length, items }, 200);
  })
  .openapi(downloadRoute, async (c) => {
    const user = c.get("user");
    const { id } = c.req.valid("param");
    const db = getDb(c.env.DB);
    const row = await db
      .select()
      .from(media)
      .where(and(eq(media.id, id), eq(media.userId, user.id)))
      .get();
    if (row?.status !== "ready" || row.deletedAt) {
      return c.json({ error: "not_found", message: "Elemento no encontrado." }, 404);
    }
    // No hay columna de nombre original: se deriva uno legible y único.
    const prefix = row.mediaType === "video" ? "VID" : "IMG";
    const filename = `${prefix}-${row.sha256.slice(0, 16)}.${row.ext}`;
    const url = await presignGetDownload(c.env, row.r2KeyOriginal, filename);
    return c.json({ url, filename }, 200);
  })
  .openapi(deleteRoute, async (c) => {
    const user = c.get("user");
    const { id } = c.req.valid("param");
    const db = getDb(c.env.DB);
    const res = await db
      .update(media)
      .set({ deletedAt: Date.now(), updatedAt: Date.now() })
      .where(and(eq(media.id, id), eq(media.userId, user.id), isNull(media.deletedAt)));
    if ((res.meta.changes ?? 0) === 0) {
      return c.json({ error: "not_found", message: "Elemento no encontrado." }, 404);
    }
    return c.json({ ok: true } as const, 200);
  })
  .openapi(restoreRoute, async (c) => {
    const user = c.get("user");
    const { id } = c.req.valid("param");
    const db = getDb(c.env.DB);
    const res = await db
      .update(media)
      .set({ deletedAt: null, updatedAt: Date.now() })
      .where(and(eq(media.id, id), eq(media.userId, user.id)));
    if ((res.meta.changes ?? 0) === 0) {
      return c.json({ error: "not_found", message: "Elemento no encontrado." }, 404);
    }
    return c.json({ ok: true } as const, 200);
  })
  .openapi(favoriteRoute, async (c) => {
    const user = c.get("user");
    const { id } = c.req.valid("param");
    const db = getDb(c.env.DB);
    const row = await db
      .select({ id: media.id, isFavorite: media.isFavorite })
      .from(media)
      .where(
        and(
          eq(media.id, id),
          eq(media.userId, user.id),
          eq(media.status, "ready"),
          isNull(media.deletedAt),
        ),
      )
      .get();
    if (!row) {
      return c.json({ error: "not_found", message: "Elemento no encontrado." }, 404);
    }
    const isFavorite = !row.isFavorite;
    await db.update(media).set({ isFavorite, updatedAt: Date.now() }).where(eq(media.id, row.id));
    return c.json({ id: row.id, isFavorite }, 200);
  })
  .openapi(trashRoute, async (c) => {
    const user = c.get("user");
    const { cursor, limit } = c.req.valid("query");

    let cur: { t: number; id: string } | null = null;
    if (cursor) {
      cur = decodeCursor(cursor);
      if (!cur) {
        return c.json(
          { error: "invalid_cursor", message: "El cursor de paginación es inválido." },
          400,
        );
      }
    }

    const db = getDb(c.env.DB);
    const conditions = [
      eq(media.userId, user.id),
      eq(media.status, "ready"),
      isNotNull(media.deletedAt),
    ];

    if (cur) {
      const cond = or(
        lt(media.deletedAt, cur.t),
        and(eq(media.deletedAt, cur.t), lt(media.id, cur.id)),
      );
      if (cond) conditions.push(cond);
    }

    const rows = await db
      .select()
      .from(media)
      .where(and(...conditions))
      .orderBy(desc(media.deletedAt), desc(media.id))
      .limit(limit + 1);

    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const nextCursor =
      rows.length > limit && last && last.deletedAt != null
        ? encodeCursor({ t: last.deletedAt, id: last.id })
        : null;

    const thumbUrls = await presignGetBatch(
      c.env,
      page.map((m) => m.r2KeyThumb),
    );
    const items = page.map((m) => ({
      id: m.id,
      sha256: m.sha256,
      mediaType: m.mediaType,
      takenAt: m.takenAt,
      dateGroup: m.dateGroup,
      width: m.width,
      height: m.height,
      durationMs: m.durationMs,
      isFavorite: m.isFavorite,
      isScreenshot: Boolean(m.isScreenshot),
      isDocument: Boolean(m.isDocument),
      thumbhash: m.thumbhash,
      thumbUrl: thumbUrls[m.r2KeyThumb] ?? "",
      deletedAt: m.deletedAt ?? 0,
    }));
    return c.json({ items, nextCursor }, 200);
  })
  .openapi(privateListRoute, async (c) => {
    const user = c.get("user");
    const { cursor, limit } = c.req.valid("query");
    const cur = cursor ? decodeCursor(cursor) : null;
    if (cursor && !cur) {
      return c.json(
        { error: "invalid_cursor", message: "El cursor de paginación es inválido." },
        400,
      );
    }
    const db = getDb(c.env.DB);
    const conditions = [
      eq(media.userId, user.id),
      eq(media.status, "ready"),
      isNull(media.deletedAt),
      eq(media.isPrivate, true),
    ];
    if (cur) {
      const cond = or(
        lt(media.takenAt, cur.t),
        and(eq(media.takenAt, cur.t), lt(media.id, cur.id)),
      );
      if (cond) conditions.push(cond);
    }
    const rows = await db
      .select()
      .from(media)
      .where(and(...conditions))
      .orderBy(desc(media.takenAt), desc(media.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const nextCursor =
      rows.length > limit && last ? encodeCursor({ t: last.takenAt, id: last.id }) : null;
    const thumbUrls = await presignGetBatch(
      c.env,
      page.map((m) => m.r2KeyThumb),
    );
    const items = page.map((m) => ({
      id: m.id,
      sha256: m.sha256,
      mediaType: m.mediaType,
      takenAt: m.takenAt,
      dateGroup: m.dateGroup,
      width: m.width,
      height: m.height,
      durationMs: m.durationMs,
      isFavorite: m.isFavorite,
      isScreenshot: Boolean(m.isScreenshot),
      isDocument: Boolean(m.isDocument),
      thumbhash: m.thumbhash,
      thumbUrl: thumbUrls[m.r2KeyThumb] ?? "",
    }));
    c.header("Cache-Control", "no-store");
    return c.json({ items, nextCursor }, 200);
  })
  .openapi(setPrivateRoute, async (c) => {
    const user = c.get("user");
    const { ids, isPrivate } = c.req.valid("json");
    const db = getDb(c.env.DB);
    const now = Date.now();
    const update = db
      .update(media)
      .set({ isPrivate, updatedAt: now })
      .where(and(eq(media.userId, user.id), inArray(media.id, ids), isNull(media.deletedAt)))
      // `meta.changes` también cuenta lo que tocan los triggers de FTS.
      .returning({ id: media.id });
    if (!isPrivate) {
      return c.json({ ok: true as const, updated: (await update).length }, 200);
    }
    // En un solo lote: nunca queda privado y a la vez visible en un álbum compartido.
    const ownAlbums = db.select({ id: album.id }).from(album).where(eq(album.userId, user.id));
    const [updated] = await db.batch([
      update,
      db
        .delete(albumMedia)
        .where(and(inArray(albumMedia.mediaId, ids), inArray(albumMedia.albumId, ownAlbums))),
      db
        .update(album)
        .set({ coverMediaId: null, updatedAt: now })
        .where(and(eq(album.userId, user.id), inArray(album.coverMediaId, ids))),
    ]);
    return c.json({ ok: true as const, updated: updated.length }, 200);
  })
  .openapi(emptyTrashRoute, async (c) => {
    const user = c.get("user");
    const db = getDb(c.env.DB);
    const BATCH_SIZE = 250;

    const trashItems = await db
      .select()
      .from(media)
      .where(and(eq(media.userId, user.id), isNotNull(media.deletedAt)))
      .limit(BATCH_SIZE);

    if (trashItems.length === 0) {
      return c.json({ ok: true as const, deletedCount: 0, remainingCount: 0, hasMore: false }, 200);
    }

    const keys = trashItems.flatMap((m) =>
      [m.r2KeyThumb, m.r2KeyOriginal, m.r2KeyPreview].filter(Boolean),
    ) as string[];
    if (keys.length > 0) {
      await c.env.BUCKET.delete(keys);
    }

    const ids = trashItems.map((m) => m.id);
    let deleted = 0;
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100);
      const res = await db
        .delete(media)
        .where(and(inArray(media.id, chunk), isNotNull(media.deletedAt)));
      deleted += res.meta.changes ?? 0;
    }

    // Si otra petición borró parte del lote, NO descontamos cuota: restar dos
    // veces corrompería used_bytes. El cron de reconciliación lo corrige.
    if (deleted === trashItems.length) {
      let bytesFreed = 0;
      let reservedFreed = 0;
      for (const m of trashItems) {
        const total = m.fileSize + m.thumbSize + (m.previewSize ?? 0);
        if (m.status === "ready") bytesFreed += total;
        else reservedFreed += total;
      }
      if (bytesFreed > 0) {
        await removeStorageUsage(db, user.id, bytesFreed);
      }
      if (reservedFreed > 0) {
        await releaseStorageReservation(db, user.id, reservedFreed);
      }
    }

    const countRow = await db
      .select({ count: sql<number>`count(*)` })
      .from(media)
      .where(and(eq(media.userId, user.id), isNotNull(media.deletedAt)))
      .get();
    const remainingCount = countRow?.count ?? 0;

    return c.json(
      {
        ok: true as const,
        deletedCount: trashItems.length,
        remainingCount,
        hasMore: remainingCount > 0,
      },
      200,
    );
  })
  .openapi(statsRoute, async (c) => {
    const user = c.get("user");
    const db = getDb(c.env.DB);
    const [row, quotaRow] = await Promise.all([
      db
        .select({
          count: sql<number>`count(*)`,
          totalBytes: sql<number>`coalesce(sum(${media.fileSize}), 0)`,
          lastUploadAt: sql<number | null>`max(${media.createdAt})`,
        })
        .from(media)
        .where(and(eq(media.userId, user.id), eq(media.status, "ready"), isNull(media.deletedAt)))
        .get(),
      db
        .select({ maxBytes: userStorageStats.maxBytes })
        .from(userStorageStats)
        .where(eq(userStorageStats.userId, user.id))
        .get(),
    ]);
    return c.json(
      {
        count: row?.count ?? 0,
        totalBytes: row?.totalBytes ?? 0,
        lastUploadAt: row?.lastUploadAt ?? null,
        quotaBytes: quotaRow?.maxBytes ?? defaultStorageQuotaBytes(c.env),
      },
      200,
    );
  })
  .openapi(presignBatchRoute, async (c) => {
    const user = c.get("user");
    const { keys } = c.req.valid("json");

    // Ownership: solo claves bajo el prefijo del usuario. Cualquier otra clave
    // es una fuga de archivos ajenos (403 sin firmar nada).
    const prefix = `users/${user.id}/`;
    if (keys.some((k) => !k.startsWith(prefix))) {
      return c.json({ error: "forbidden", message: "Clave fuera de tu espacio." }, 403);
    }

    const urls = await presignGetBatch(c.env, keys);
    return c.json({ urls }, 200);
  });
