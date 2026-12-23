import {
  BYTES_PER_GIB,
  DEFAULT_MONTHLY_BUDGET_ALERT_USD,
  MAX_QUOTA_BYTES,
  MIN_QUOTA_BYTES,
  STORAGE_QUOTA_BYTES,
} from "@photos/shared";

export type AiBinding = {
  run: (
    model: string,
    inputs: Record<string, unknown>,
    options?: Record<string, unknown>,
  ) => Promise<unknown>;
};

export type Bindings = {
  DB: D1Database;
  BUCKET: R2Bucket;
  /** Cloudflare Workers AI para reconocimiento visual y etiquetado automático. */
  AI?: AiBinding;
  UPLOAD_LIMITER?: RateLimit;
  /** Rate limit de Cloudflare para /api/auth/* (login/registro); ausente en dev/tests. */
  AUTH_LIMITER?: RateLimit;
  /** Rate limit por IP para los enlaces públicos (/albums/public/*); ausente en dev/tests. */
  SHARE_LIMITER?: RateLimit;
  /** Rate limit por usuario para las rutas de etiquetado con IA; ausente en dev/tests. */
  AI_LIMITER?: RateLimit;
  /** Cloudflare Analytics Engine para telemetría operativa de subidas y rendimiento. */
  ANALYTICS?: AnalyticsEngineDataset;

  /** Entorno de ejecución (ej. "production", "development", "test"). */
  ENVIRONMENT?: string;

  R2_ACCOUNT_ID: string;
  R2_ACCESS_KEY_ID: string;
  R2_SECRET_ACCESS_KEY: string;
  R2_BUCKET_NAME: string;
  PRESIGN_TTL_SECONDS: string;
  MAX_ORIGINAL_BYTES: string;

  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;

  /** Orígenes web permitidos por CORS, separados por coma (ej. "http://localhost:8081,https://photos-web.workers.dev"). */
  WEB_ORIGINS?: string;

  /** Email que habilita las rutas /v1/admin/*; ausente → 403 para todos. */
  ADMIN_EMAIL?: string;

  /** API key de Resend para correos transaccionales; ausente → el envío se loguea (dev). */
  RESEND_API_KEY?: string;

  /** Remitente de correos transaccionales (ej. "Photos <no-reply@dominio.com>"). */
  EMAIL_FROM?: string;

  /** Días de gracia para verificar el email antes de bloquear subidas (por defecto "7"). */
  EMAIL_VERIFICATION_GRACE_DAYS?: string;

  /** Versión desplegada (wrangler --var APP_VERSION=<tag>); expuesta en /version. */
  APP_VERSION?: string;
  /** Commit desplegado (wrangler --var GIT_SHA=<sha>); expuesta en /version. */
  GIT_SHA?: string;

  /** Tope diario de elementos etiquetados con IA por usuario (por defecto 200). */
  AI_DAILY_LIMIT?: string;

  /**
   * Cuota por defecto para usuarios nuevos en GB (opcional; por defecto 20 GB).
   * Los usuarios existentes conservan su `max_bytes` individual en `user_storage_stats`
   * y pueden ajustarse desde `PATCH /v1/admin/users/:id/quota`.
   */
  DEFAULT_STORAGE_QUOTA_GB?: string;

  /**
   * Umbral mensual de aviso de gasto en R2 en USD (opcional; por defecto 5 USD/mes).
   * Se expone en `/v1/user/storage/breakdown` y `/v1/admin/storage`.
   */
  R2_MONTHLY_BUDGET_ALERT_USD?: string;

  /** DSN de Sentry (secret). Sin él la telemetría queda desactivada. */
  SENTRY_DSN?: string;
  /** Entorno de Sentry; por defecto "production". */
  SENTRY_ENVIRONMENT?: string;
};

export function webOrigins(env: Bindings): string[] {
  return (env.WEB_ORIGINS ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
}

/** Cuota inicial en bytes para cuentas nuevas según DEFAULT_STORAGE_QUOTA_GB (fallback 20 GB). */
export function defaultStorageQuotaBytes(env: Pick<Bindings, "DEFAULT_STORAGE_QUOTA_GB">): number {
  const raw = env.DEFAULT_STORAGE_QUOTA_GB?.trim();
  if (!raw) return STORAGE_QUOTA_BYTES;
  const gb = Number(raw);
  if (!Number.isFinite(gb) || gb <= 0) return STORAGE_QUOTA_BYTES;
  const bytes = Math.round(gb * BYTES_PER_GIB);
  return Math.min(MAX_QUOTA_BYTES, Math.max(MIN_QUOTA_BYTES, bytes));
}

/** Umbral de aviso de gasto mensual en R2 (USD) según R2_MONTHLY_BUDGET_ALERT_USD (fallback 5 USD). */
export function monthlyBudgetAlertUsd(env: Pick<Bindings, "R2_MONTHLY_BUDGET_ALERT_USD">): number {
  const raw = env.R2_MONTHLY_BUDGET_ALERT_USD?.trim();
  if (!raw) return DEFAULT_MONTHLY_BUDGET_ALERT_USD;
  const usd = Number(raw);
  if (!Number.isFinite(usd) || usd < 0) return DEFAULT_MONTHLY_BUDGET_ALERT_USD;
  return Math.round(usd * 100) / 100;
}

export type SessionUser = {
  id: string;
  email: string;
  name: string;
  image?: string | null;
  emailVerified?: boolean;
  createdAt?: Date | number;
};

export type Variables = {
  user: SessionUser;
  sessionId: string;
};

export type AppEnv = {
  Bindings: Bindings;
  Variables: Variables;
};
