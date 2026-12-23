import {
  computeStorageProjection,
  DEFAULT_MONTHLY_BUDGET_ALERT_USD,
  R2_FREE_TIER_BYTES,
  R2_PRICE_PER_GB_MONTH_USD,
  STORAGE_QUOTA_BYTES,
  type StorageBreakdownResponse,
} from "@photos/shared";
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { media, userStorageStats } from "../db/schema";

/**
 * Pasa bytes reservados a usados al confirmarse la subida (/uploads/{id}/complete).
 * Atómico: reduce reservedBytes e incrementa usedBytes y mediaCount.
 */
export async function confirmStorageUsage(db: Db, userId: string, bytes: number): Promise<void> {
  const now = Date.now();
  await db.run(
    sql`UPDATE user_storage_stats
        SET reserved_bytes = max(0, reserved_bytes - ${bytes}),
            used_bytes = used_bytes + ${bytes},
            media_count = media_count + 1,
            updated_at = ${now}
        WHERE user_id = ${userId}`,
  );
}

/**
 * Alias de compatibilidad para sumar uso confirmado de cuota.
 */
export async function addStorageUsage(db: Db, userId: string, bytes: number): Promise<void> {
  return confirmStorageUsage(db, userId, bytes);
}

/**
 * Reserva bytes en la cuota del usuario de forma atómica (/uploads/init).
 * Si (used_bytes + reserved_bytes + bytes) > max_bytes, el WHERE falla y changes === 0,
 * rechazando la reserva para evitar sobrepasar la cuota concurrentemente.
 */
export async function reserveStorageQuota(
  db: Db,
  userId: string,
  bytes: number,
  defaultMaxBytes = STORAGE_QUOTA_BYTES,
): Promise<boolean> {
  await getUsageBytes(db, userId, defaultMaxBytes);
  const now = Date.now();
  const res = await db.run(
    sql`UPDATE user_storage_stats
        SET reserved_bytes = reserved_bytes + ${bytes},
            updated_at = ${now}
        WHERE user_id = ${userId}
          AND (used_bytes + reserved_bytes + ${bytes}) <= max_bytes`,
  );
  return (res.meta.changes ?? 0) > 0;
}

/**
 * Libera bytes reservados cuando una subida pendiente expira o se cancela.
 */
export async function releaseStorageReservation(
  db: Db,
  userId: string,
  bytes: number,
): Promise<void> {
  const now = Date.now();
  await db.run(
    sql`UPDATE user_storage_stats
        SET reserved_bytes = max(0, reserved_bytes - ${bytes}),
            updated_at = ${now}
        WHERE user_id = ${userId}`,
  );
}

/**
 * Resta bytes al purgar definitivamente un medio 'ready'. Se clampea a 0 para
 * tolerar desbalances históricos (filas contadas antes de existir la tabla).
 */
export async function removeStorageUsage(db: Db, userId: string, bytes: number): Promise<void> {
  await removeStorageUsageBulk(db, userId, bytes, 1);
}

/**
 * Variante para lotes: descuenta bytes y N medios en UNA query. El cron la usa
 * para no hacer una query por fila (límite de 1.000 por invocación de D1).
 */
export async function removeStorageUsageBulk(
  db: Db,
  userId: string,
  bytes: number,
  count: number,
): Promise<void> {
  await db
    .update(userStorageStats)
    .set({
      usedBytes: sql`max(0, ${userStorageStats.usedBytes} - ${bytes})`,
      mediaCount: sql`max(0, ${userStorageStats.mediaCount} - ${count})`,
      updatedAt: Date.now(),
    })
    .where(eq(userStorageStats.userId, userId));
}

/**
 * Uso actual del usuario para decisiones (cuota en /uploads/init). Si no hay
 * fila en user_storage_stats (cuentas anteriores al contador), se materializa
 * perezosa con el SUM real sobre media — auto-sana el drift histórico en la
 * primera lectura en vez de esperar a la reconciliación del cron.
 */
export async function getUsageBytes(
  db: Db,
  userId: string,
  defaultMaxBytes = STORAGE_QUOTA_BYTES,
): Promise<{ usedBytes: number; reservedBytes: number; maxBytes: number; mediaCount: number }> {
  const row = await db
    .select()
    .from(userStorageStats)
    .where(eq(userStorageStats.userId, userId))
    .get();
  if (row) {
    return {
      usedBytes: row.usedBytes,
      reservedBytes: row.reservedBytes,
      maxBytes: row.maxBytes,
      mediaCount: row.mediaCount,
    };
  }

  const [aggReady, aggPending] = await Promise.all([
    db
      .select({
        bytes: sql<number>`coalesce(sum(${media.fileSize} + ${media.thumbSize} + coalesce(${media.previewSize}, 0)), 0)`,
        cnt: sql<number>`count(*)`,
      })
      .from(media)
      .where(and(eq(media.userId, userId), eq(media.status, "ready")))
      .get(),
    db
      .select({
        bytes: sql<number>`coalesce(sum(${media.fileSize} + ${media.thumbSize} + coalesce(${media.previewSize}, 0)), 0)`,
      })
      .from(media)
      .where(and(eq(media.userId, userId), eq(media.status, "pending")))
      .get(),
  ]);

  const usedBytes = aggReady?.bytes ?? 0;
  const reservedBytes = aggPending?.bytes ?? 0;
  const mediaCount = aggReady?.cnt ?? 0;
  await db
    .insert(userStorageStats)
    .values({
      userId,
      usedBytes,
      reservedBytes,
      maxBytes: defaultMaxBytes,
      mediaCount,
      updatedAt: Date.now(),
    })
    .onConflictDoNothing();
  return { usedBytes, reservedBytes, maxBytes: defaultMaxBytes, mediaCount };
}

/**
 * Actualiza la cuota individual de un usuario (`user_storage_stats.max_bytes`).
 * Si el usuario aún no tiene fila en `user_storage_stats`, la materializa antes.
 */
export async function setUserStorageQuota(
  db: Db,
  userId: string,
  maxBytes: number,
  defaultMaxBytes = STORAGE_QUOTA_BYTES,
): Promise<{ previousMaxBytes: number; maxBytes: number }> {
  const current = await getUsageBytes(db, userId, defaultMaxBytes);
  await db
    .update(userStorageStats)
    .set({ maxBytes, updatedAt: Date.now() })
    .where(eq(userStorageStats.userId, userId));
  return { previousMaxBytes: current.maxBytes, maxBytes };
}

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Desglose detallado de almacenamiento del usuario (fotos, vídeos, papelera,
 * crecimiento en los últimos 30 días, proyección y estimación de coste R2).
 * Ejecuta una única query agregada sobre `media` del usuario.
 */
export async function getUserStorageBreakdown(
  db: Db,
  userId: string,
  options?: { defaultMaxBytes?: number; budgetAlertUsd?: number; now?: number },
): Promise<StorageBreakdownResponse> {
  const now = options?.now ?? Date.now();
  const since30d = now - THIRTY_DAYS_MS;
  const defaultMaxBytes = options?.defaultMaxBytes ?? STORAGE_QUOTA_BYTES;
  const budgetAlertUsd = options?.budgetAlertUsd ?? DEFAULT_MONTHLY_BUDGET_ALERT_USD;

  const [usage, agg] = await Promise.all([
    getUsageBytes(db, userId, defaultMaxBytes),
    db
      .select({
        photosBytes: sql<number>`coalesce(sum(CASE WHEN ${media.deletedAt} IS NULL AND ${media.mediaType} = 'photo' THEN ${media.fileSize} + ${media.thumbSize} + coalesce(${media.previewSize}, 0) ELSE 0 END), 0)`,
        photosCount: sql<number>`coalesce(sum(CASE WHEN ${media.deletedAt} IS NULL AND ${media.mediaType} = 'photo' THEN 1 ELSE 0 END), 0)`,
        videosBytes: sql<number>`coalesce(sum(CASE WHEN ${media.deletedAt} IS NULL AND ${media.mediaType} = 'video' THEN ${media.fileSize} + ${media.thumbSize} + coalesce(${media.previewSize}, 0) ELSE 0 END), 0)`,
        videosCount: sql<number>`coalesce(sum(CASE WHEN ${media.deletedAt} IS NULL AND ${media.mediaType} = 'video' THEN 1 ELSE 0 END), 0)`,
        trashBytes: sql<number>`coalesce(sum(CASE WHEN ${media.deletedAt} IS NOT NULL THEN ${media.fileSize} + ${media.thumbSize} + coalesce(${media.previewSize}, 0) ELSE 0 END), 0)`,
        trashCount: sql<number>`coalesce(sum(CASE WHEN ${media.deletedAt} IS NOT NULL THEN 1 ELSE 0 END), 0)`,
        derivativesBytes: sql<number>`coalesce(sum(CASE WHEN ${media.deletedAt} IS NULL THEN ${media.thumbSize} + coalesce(${media.previewSize}, 0) ELSE 0 END), 0)`,
        last30DaysBytes: sql<number>`coalesce(sum(CASE WHEN ${media.createdAt} >= ${since30d} THEN ${media.fileSize} + ${media.thumbSize} + coalesce(${media.previewSize}, 0) ELSE 0 END), 0)`,
        last30DaysCount: sql<number>`coalesce(sum(CASE WHEN ${media.createdAt} >= ${since30d} THEN 1 ELSE 0 END), 0)`,
      })
      .from(media)
      .where(and(eq(media.userId, userId), eq(media.status, "ready")))
      .get(),
  ]);

  const photosBytes = Number(agg?.photosBytes ?? 0);
  const photosCount = Number(agg?.photosCount ?? 0);
  const videosBytes = Number(agg?.videosBytes ?? 0);
  const videosCount = Number(agg?.videosCount ?? 0);
  const trashBytes = Number(agg?.trashBytes ?? 0);
  const trashCount = Number(agg?.trashCount ?? 0);
  const derivativesBytes = Number(agg?.derivativesBytes ?? 0);
  const last30DaysBytes = Number(agg?.last30DaysBytes ?? 0);
  const last30DaysCount = Number(agg?.last30DaysCount ?? 0);

  const usedPercent =
    usage.maxBytes > 0
      ? Math.min(100, Math.round((usage.usedBytes / usage.maxBytes) * 10000) / 100)
      : 0;

  const projection = computeStorageProjection({
    usedBytes: usage.usedBytes,
    maxBytes: usage.maxBytes,
    last30DaysBytes,
    budgetAlertUsd,
  });

  return {
    usedBytes: usage.usedBytes,
    reservedBytes: usage.reservedBytes,
    maxBytes: usage.maxBytes,
    mediaCount: usage.mediaCount,
    usedPercent,
    photos: { bytes: photosBytes, count: photosCount },
    videos: { bytes: videosBytes, count: videosCount },
    trash: { bytes: trashBytes, count: trashCount },
    derivativesBytes,
    growth: {
      last30DaysBytes,
      last30DaysCount,
      projectedBytes3m: projection.projectedBytes3m,
      projectedBytes12m: projection.projectedBytes12m,
      daysUntilQuotaFull: projection.daysUntilQuotaFull,
    },
    cost: {
      freeTierBytes: R2_FREE_TIER_BYTES,
      pricePerGbMonthUsd: R2_PRICE_PER_GB_MONTH_USD,
      currentMonthlyUsd: projection.currentMonthlyUsd,
      projected3mMonthlyUsd: projection.projected3mMonthlyUsd,
      projected12mMonthlyUsd: projection.projected12mMonthlyUsd,
      budgetAlertUsd: projection.budgetAlertUsd,
      overBudget: projection.overBudget,
      projectedOverBudget: projection.projectedOverBudget,
    },
  };
}

/**
 * Reescribe el contador con el valor calculado (SET, no ADD): lo usa la
 * reconciliación del cron para corregir cualquier drift acumulado.
 */
export async function setStorageUsage(
  db: Db,
  userId: string,
  bytes: number,
  count: number,
  reservedBytes = 0,
): Promise<void> {
  const now = Date.now();
  await db
    .insert(userStorageStats)
    .values({
      userId,
      usedBytes: bytes,
      reservedBytes,
      maxBytes: STORAGE_QUOTA_BYTES,
      mediaCount: count,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: userStorageStats.userId,
      set: { usedBytes: bytes, reservedBytes, mediaCount: count, updatedAt: now },
    });
}

/**
 * Reconciliación rápida de reservas de cuota por usuario individual.
 * 1. Poda subidas 'pending' obsoletas que hayan superado el TTL.
 * 2. Recalcula reserved_bytes sumando únicamente los 'pending' vigentes del usuario.
 * 3. Actualiza reserved_bytes en user_storage_stats sin modificar used_bytes.
 */
export async function reconcileUserReservations(
  db: Db,
  userId: string,
  stalePendingTtlMs = 2 * 3600 * 1000,
): Promise<number> {
  const now = Date.now();
  if (stalePendingTtlMs > 0) {
    const staleThreshold = now - stalePendingTtlMs;
    await db
      .delete(media)
      .where(
        and(
          eq(media.userId, userId),
          eq(media.status, "pending"),
          lt(media.updatedAt, staleThreshold),
        ),
      );
  }

  const aggPending = await db
    .select({
      bytes: sql<number>`coalesce(sum(${media.fileSize} + ${media.thumbSize} + coalesce(${media.previewSize}, 0)), 0)`,
    })
    .from(media)
    .where(and(eq(media.userId, userId), eq(media.status, "pending")))
    .get();

  const realReservedBytes = aggPending?.bytes ?? 0;

  await db
    .update(userStorageStats)
    .set({ reservedBytes: realReservedBytes, updatedAt: now })
    .where(eq(userStorageStats.userId, userId));

  return realReservedBytes;
}

/**
 * Reconciliación por usuario individual (usada reactivamente ante cuota excedida
 * y por herramientas administrativas de reconciliación).
 * 1. Poda subidas 'pending' obsoletas que hayan superado el TTL.
 * 2. Recalcula used_bytes (media 'ready') y reserved_bytes (media 'pending' vigentes).
 * 3. Actualiza user_storage_stats atómicamente.
 */
export async function reconcileUserStorage(
  db: Db,
  userId: string,
  stalePendingTtlMs = 2 * 3600 * 1000,
): Promise<{ usedBytes: number; reservedBytes: number; maxBytes: number; mediaCount: number }> {
  const now = Date.now();
  if (stalePendingTtlMs > 0) {
    const staleThreshold = now - stalePendingTtlMs;
    await db
      .delete(media)
      .where(
        and(
          eq(media.userId, userId),
          eq(media.status, "pending"),
          lt(media.updatedAt, staleThreshold),
        ),
      );
  }

  const [aggReady, aggPending] = await Promise.all([
    db
      .select({
        bytes: sql<number>`coalesce(sum(${media.fileSize} + ${media.thumbSize} + coalesce(${media.previewSize}, 0)), 0)`,
        cnt: sql<number>`count(*)`,
      })
      .from(media)
      .where(and(eq(media.userId, userId), eq(media.status, "ready")))
      .get(),
    db
      .select({
        bytes: sql<number>`coalesce(sum(${media.fileSize} + ${media.thumbSize} + coalesce(${media.previewSize}, 0)), 0)`,
      })
      .from(media)
      .where(and(eq(media.userId, userId), eq(media.status, "pending")))
      .get(),
  ]);

  const usedBytes = aggReady?.bytes ?? 0;
  const reservedBytes = aggPending?.bytes ?? 0;
  const count = aggReady?.cnt ?? 0;

  await db
    .insert(userStorageStats)
    .values({
      userId,
      usedBytes,
      reservedBytes,
      maxBytes: STORAGE_QUOTA_BYTES,
      mediaCount: count,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: userStorageStats.userId,
      set: { usedBytes, reservedBytes, mediaCount: count, updatedAt: now },
    });

  const saved = await db
    .select({ maxBytes: userStorageStats.maxBytes })
    .from(userStorageStats)
    .where(eq(userStorageStats.userId, userId))
    .get();

  return {
    usedBytes,
    reservedBytes,
    maxBytes: saved?.maxBytes ?? STORAGE_QUOTA_BYTES,
    mediaCount: count,
  };
}

/**
 * Reconciliación completa: recalcula user_storage_stats desde media
 * (status='ready', incluye papelera — sigue ocupando R2 hasta la purga) y
 * pone a 0 las filas de usuarios sin media ready. media es la fuente de
 * verdad; esta pasada auto-corrige drift de bugs o histórico.
 */
export async function reconcileStorageStats(db: Db): Promise<number> {
  const [aggReady, aggPending] = await Promise.all([
    db
      .select({
        userId: media.userId,
        bytes: sql<number>`coalesce(sum(${media.fileSize} + ${media.thumbSize} + coalesce(${media.previewSize}, 0)), 0)`,
        cnt: sql<number>`count(*)`,
      })
      .from(media)
      .where(eq(media.status, "ready"))
      .groupBy(media.userId),
    db
      .select({
        userId: media.userId,
        bytes: sql<number>`coalesce(sum(${media.fileSize} + ${media.thumbSize} + coalesce(${media.previewSize}, 0)), 0)`,
      })
      .from(media)
      .where(eq(media.status, "pending"))
      .groupBy(media.userId),
  ]);

  const pendingByUser = new Map(aggPending.map((r) => [r.userId, r.bytes]));
  const allUserIds = new Set<string>();

  const CONCURRENCY = 10;
  const readyTasks = aggReady.map((row) => async () => {
    allUserIds.add(row.userId);
    const reserved = pendingByUser.get(row.userId) ?? 0;
    await setStorageUsage(db, row.userId, row.bytes, row.cnt, reserved);
  });
  for (let i = 0; i < readyTasks.length; i += CONCURRENCY) {
    await Promise.all(readyTasks.slice(i, i + CONCURRENCY).map((t) => t()));
  }

  const pendingOnly = aggPending.filter((row) => !allUserIds.has(row.userId));
  for (const row of pendingOnly) allUserIds.add(row.userId);
  const pendingTasks = pendingOnly.map((row) => async () => {
    await setStorageUsage(db, row.userId, 0, 0, row.bytes);
  });
  for (let i = 0; i < pendingTasks.length; i += CONCURRENCY) {
    await Promise.all(pendingTasks.slice(i, i + CONCURRENCY).map((t) => t()));
  }

  // Poner a 0 las filas de usuarios sin media. `notInArray` con todos los
  // usuarios superaría los 100 parámetros de D1: se leen las filas y se
  // actualizan solo las que sobran (en lotes de 90 ids).
  const statRows = await db.select({ userId: userStorageStats.userId }).from(userStorageStats);
  const staleIds = statRows.map((r) => r.userId).filter((id) => !allUserIds.has(id));
  for (let i = 0; i < staleIds.length; i += 90) {
    const slice = staleIds.slice(i, i + 90);
    await db
      .update(userStorageStats)
      .set({ usedBytes: 0, reservedBytes: 0, mediaCount: 0, updatedAt: Date.now() })
      .where(inArray(userStorageStats.userId, slice));
  }

  return allUserIds.size;
}
