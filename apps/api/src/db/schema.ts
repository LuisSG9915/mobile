import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

// ---------- Better Auth ----------

export const user = sqliteTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: integer("email_verified", { mode: "boolean" }).notNull().default(false),
  image: text("image"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

export const session = sqliteTable("session", {
  id: text("id").primaryKey(),
  expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
  token: text("token").notNull().unique(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
});

export const account = sqliteTable("account", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: integer("access_token_expires_at", { mode: "timestamp" }),
  refreshTokenExpiresAt: integer("refresh_token_expires_at", { mode: "timestamp" }),
  scope: text("scope"),
  password: text("password"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

export const verification = sqliteTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }),
  updatedAt: integer("updated_at", { mode: "timestamp" }),
});

// ---------- Media ----------

export const media = sqliteTable(
  "media",
  {
    id: text("id").primaryKey(), // crypto.randomUUID()
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    sha256: text("sha256").notNull(), // hex en minúsculas
    mediaType: text("media_type", { enum: ["photo", "video"] }).notNull(),
    mimeType: text("mime_type").notNull(),
    ext: text("ext").notNull(),
    takenAt: integer("taken_at").notNull(), // epoch ms
    // YYYY-MM-DD en UTC derivado de taken_at. El default '' solo existe para
    // permitir el ALTER TABLE sobre filas previas; la app siempre lo escribe.
    dateGroup: text("date_group").notNull().default(""),
    latitude: real("latitude"),
    longitude: real("longitude"),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    durationMs: integer("duration_ms"),
    thumbhash: text("thumbhash").notNull(), // base64
    r2KeyOriginal: text("r2_key_original").notNull(),
    r2KeyThumb: text("r2_key_thumb").notNull(),
    r2KeyPreview: text("r2_key_preview"),
    fileSize: integer("file_size").notNull(),
    thumbSize: integer("thumb_size").notNull(),
    previewSize: integer("preview_size"),
    // ID de la subida multipart en curso (solo status='pending'). Permite
    // reanudar contra la misma MPU en vez de crear una nueva con etags viejos.
    uploadId: text("upload_id"),
    status: text("status", { enum: ["pending", "ready"] })
      .notNull()
      .default("pending"),
    // Favorito del usuario: conmuta vía POST /media/{id}/favorite.
    isFavorite: integer("is_favorite", { mode: "boolean" }).notNull().default(false),
    // Carpeta privada: solo aparece en GET /private; nunca en timeline, búsqueda, álbumes ni shares.
    isPrivate: integer("is_private", { mode: "boolean" }).notNull().default(false),
    // Pie de foto / notas / descripción para búsqueda y detalle
    caption: text("caption"),
    // Etiquetas de usuario en formato JSON array (ej. '["viaje","playa"]')
    tags: text("tags"),
    // Metadatos EXIF fotográficos
    cameraMake: text("camera_make"),
    cameraModel: text("camera_model"),
    lensModel: text("lens_model"),
    focalLength: real("focal_length"),
    fNumber: real("f_number"),
    iso: integer("iso"),
    exposureTime: text("exposure_time"),
    // Geocodificación inversa derivada del GPS (ciudad, país y nombre legible)
    city: text("city"),
    country: text("country"),
    locationName: text("location_name"),
    // Clasificación automática de capturas y documentos
    isScreenshot: integer("is_screenshot", { mode: "boolean" }).notNull().default(false),
    isDocument: integer("is_document", { mode: "boolean" }).notNull().default(false),
    // Texto extraído por OCR (indexado en media_fts) y marca de escaneo
    ocrText: text("ocr_text"),
    ocrProcessedAt: integer("ocr_processed_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (t) => [
    uniqueIndex("media_user_sha").on(t.userId, t.sha256),
    index("media_timeline").on(t.userId, t.status, t.deletedAt, t.takenAt, t.id),
    index("media_favorites").on(t.userId, t.isFavorite, t.deletedAt, t.takenAt),
    index("idx_media_date_group").on(t.userId, t.dateGroup),
    index("media_status_created").on(t.status, t.createdAt),
    index("media_deleted").on(t.deletedAt),
    index("idx_media_location").on(t.userId, t.latitude, t.longitude),
    index("idx_media_city").on(t.userId, t.city),
    index("idx_media_screenshot").on(t.userId, t.isScreenshot),
    index("idx_media_document").on(t.userId, t.isDocument),
    index("idx_media_ocr_pending").on(t.userId, t.ocrProcessedAt),
  ],
);

// ---------- Cuota de almacenamiento ----------

/**
 * Contadores materializados de uso de R2 por usuario. Se actualizan de forma
 * atómica (upsert en /uploads/complete, decremento al purgar la papelera) para
 * responder la cuota en O(1) sin SUM() sobre media. usedBytes incluye original
 * + miniatura y los elementos en papelera (siguen ocupando R2 hasta la purga).
 */
export const userStorageStats = sqliteTable("user_storage_stats", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  usedBytes: integer("used_bytes").notNull().default(0),
  reservedBytes: integer("reserved_bytes").notNull().default(0),
  maxBytes: integer("max_bytes").notNull().default(10_737_418_240), // 10 GB
  mediaCount: integer("media_count").notNull().default(0),
  updatedAt: integer("updated_at").notNull(), // epoch ms
});

// ---------- Estado del sistema ----------

export const systemState = sqliteTable("system_state", {
  key: text("key").primaryKey(),
  value: text("value"),
  updatedAt: integer("updated_at").notNull(),
});

// ---------- Álbumes ----------

export const album = sqliteTable(
  "album",
  {
    id: text("id").primaryKey(), // crypto.randomUUID()
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    coverMediaId: text("cover_media_id").references(() => media.id, { onDelete: "set null" }),
    shareToken: text("share_token"),
    shareExpiresAt: integer("share_expires_at"),
    shareRevokedAt: integer("share_revoked_at"),
    /** Los enlaces públicos solo exponen miniaturas y previews (no originales). */
    shareAllowDownload: integer("share_allow_download", { mode: "boolean" })
      .notNull()
      .default(false),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    index("idx_album_user").on(t.userId, t.updatedAt),
    uniqueIndex("idx_album_share_token").on(t.shareToken),
  ],
);

export const albumMedia = sqliteTable(
  "album_media",
  {
    albumId: text("album_id")
      .notNull()
      .references(() => album.id, { onDelete: "cascade" }),
    mediaId: text("media_id")
      .notNull()
      .references(() => media.id, { onDelete: "cascade" }),
    addedAt: integer("added_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.albumId, t.mediaId] }),
    index("idx_album_media_album").on(t.albumId, t.addedAt),
    index("idx_album_media_media").on(t.mediaId),
  ],
);

// ---------- Etiquetas normalizadas ----------

export const mediaTags = sqliteTable(
  "media_tags",
  {
    mediaId: text("media_id")
      .notNull()
      .references(() => media.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    tag: text("tag").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.mediaId, t.tag] }),
    index("idx_media_tags_user_tag").on(t.userId, t.tag, t.mediaId),
  ],
);
