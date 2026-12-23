import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { errorSchema, mediaManifestQuerySchema, mediaManifestResponseSchema } from "@photos/shared";
import { and, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { getDb } from "../db/client";
import { album, albumMedia, media } from "../db/schema";
import type { AppEnv } from "../env";
import { decodeCursor, encodeCursor } from "../lib/cursor";
import { IN_ARRAY_CHUNK, mapInChunks } from "../lib/slices";

const err = (description: string) => ({
  content: { "application/json": { schema: errorSchema } },
  description,
});

const manifestRoute = createRoute({
  method: "get",
  path: "/media/manifest",
  tags: ["media"],
  summary: "Manifiesto paginado de originales para restaurar",
  description:
    "Lista los originales 'ready' no eliminados con los datos necesarios para restaurarlos (id, sha256, tamaño, extensión, tipo MIME, favorito, descripción y álbumes ordenados). No incluye URLs: se piden por ítem a /media/{id}/download. Paginación por cursor (taken_at, id); filtros opcionales por año y álbum.",
  request: { query: mediaManifestQuerySchema },
  responses: {
    200: {
      content: { "application/json": { schema: mediaManifestResponseSchema } },
      description: "Página del manifiesto",
    },
    400: err("Cursor inválido"),
    401: err("Sin sesión"),
  },
});

export const manifestApp = new OpenAPIHono<AppEnv>().openapi(manifestRoute, async (c) => {
  const user = c.get("user");
  const { cursor, limit, year, albumId } = c.req.valid("query");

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

  const conditions = [
    eq(media.userId, user.id),
    eq(media.status, "ready"),
    isNull(media.deletedAt),
    eq(media.isPrivate, false),
  ];
  if (year) conditions.push(sql`substr(${media.dateGroup}, 1, 4) = ${year}`);
  if (albumId) {
    // El álbum debe ser del usuario: evita enumerar medios ajenos con un albumId arbitrario.
    conditions.push(
      sql`${media.id} IN (SELECT am.media_id FROM album_media am JOIN album a ON a.id = am.album_id WHERE am.album_id = ${albumId} AND a.user_id = ${user.id})`,
    );
  }
  if (cur) {
    const curCond = or(
      lt(media.takenAt, cur.t),
      and(eq(media.takenAt, cur.t), lt(media.id, cur.id)),
    );
    if (curCond) conditions.push(curCond);
  }

  const db = getDb(c.env.DB);
  const rows = await db
    .select({
      id: media.id,
      sha256: media.sha256,
      fileSize: media.fileSize,
      ext: media.ext,
      mediaType: media.mediaType,
      takenAt: media.takenAt,
      mimeType: media.mimeType,
      isFavorite: media.isFavorite,
      caption: media.caption,
    })
    .from(media)
    .where(and(...conditions))
    .orderBy(desc(media.takenAt), desc(media.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const sliced = hasMore ? rows.slice(0, limit) : rows;

  const albumsByMedia = new Map<string, { title: string; addedAt: number }[]>();
  if (sliced.length > 0) {
    const mediaIds = sliced.map((r) => r.id);
    const albumRows = await mapInChunks(
      mediaIds,
      (chunkIds) =>
        db
          .select({
            mediaId: albumMedia.mediaId,
            title: album.title,
            addedAt: albumMedia.addedAt,
          })
          .from(albumMedia)
          .innerJoin(album, eq(album.id, albumMedia.albumId))
          .where(and(eq(album.userId, user.id), inArray(albumMedia.mediaId, chunkIds))),
      IN_ARRAY_CHUNK,
    );
    for (const row of albumRows) {
      let list = albumsByMedia.get(row.mediaId);
      if (!list) {
        list = [];
        albumsByMedia.set(row.mediaId, list);
      }
      list.push({ title: row.title, addedAt: row.addedAt });
    }
    for (const list of albumsByMedia.values()) {
      list.sort((a, b) => a.addedAt - b.addedAt || a.title.localeCompare(b.title));
    }
  }

  const items = sliced.map((r) => ({
    id: r.id,
    sha256: r.sha256,
    fileSize: r.fileSize,
    ext: r.ext,
    mediaType: r.mediaType,
    takenAt: r.takenAt,
    mimeType: r.mimeType ?? null,
    isFavorite: Boolean(r.isFavorite),
    caption: r.caption ?? null,
    albums: (albumsByMedia.get(r.id) ?? []).map((a) => a.title),
  }));

  const last = items.at(-1);
  const nextCursor = hasMore && last ? encodeCursor({ t: last.takenAt, id: last.id }) : null;
  return c.json({ items, nextCursor }, 200);
});
