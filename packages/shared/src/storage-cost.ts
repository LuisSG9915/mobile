/**
 * Modelo de costes y proyección de almacenamiento en Cloudflare R2.
 *
 * Referencia tarifaria estándar de R2:
 * - Primeros 10 GB-mes gratis (`R2_FREE_TIER_BYTES`)
 * - 0.015 USD / GB-mes por encima del tramo gratuito
 * - 0 USD de egress (transferencia saliente gratuita)
 *
 * Las operaciones Class A/B no se incluyen en esta estimación base porque en
 * bibliotecas personales el almacenamiento domina el coste recurrente mensual.
 */

export const BYTES_PER_GIB = 1024 * 1024 * 1024;
export const R2_FREE_TIER_BYTES = 10 * BYTES_PER_GIB;
export const R2_PRICE_PER_GB_MONTH_USD = 0.015;
export const DEFAULT_MONTHLY_BUDGET_ALERT_USD = 5;

/** Presets de cuota en GB disponibles en el panel de administración y simulador. */
export const QUOTA_PRESETS_GB = [20, 50, 100, 200, 500, 1024] as const;

/** Límite mínimo y máximo permitido al ajustar la cuota de un usuario (1 GB a 10 TB). */
export const MIN_QUOTA_BYTES = 1 * BYTES_PER_GIB;
export const MAX_QUOTA_BYTES = 10 * 1024 * BYTES_PER_GIB;

export interface R2CostOptions {
  freeTierBytes?: number;
  pricePerGbMonthUsd?: number;
}

/**
 * Calcula el coste mensual estimado en USD en Cloudflare R2 para un volumen dado en bytes.
 * Redondea a 2 decimales (centavos USD).
 */
export function estimateR2MonthlyCostUsd(bytes: number, options?: R2CostOptions): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  const freeTierBytes = options?.freeTierBytes ?? R2_FREE_TIER_BYTES;
  const pricePerGb = options?.pricePerGbMonthUsd ?? R2_PRICE_PER_GB_MONTH_USD;
  const billableBytes = Math.max(0, bytes - freeTierBytes);
  const billableGb = billableBytes / BYTES_PER_GIB;
  return Math.round(billableGb * pricePerGb * 100) / 100;
}

export interface StorageProjectionInput {
  usedBytes: number;
  maxBytes: number;
  last30DaysBytes: number;
  budgetAlertUsd?: number;
  freeTierBytes?: number;
  pricePerGbMonthUsd?: number;
}

export interface StorageProjectionResult {
  projectedBytes3m: number;
  projectedBytes12m: number;
  daysUntilQuotaFull: number | null;
  currentMonthlyUsd: number;
  projected3mMonthlyUsd: number;
  projected12mMonthlyUsd: number;
  budgetAlertUsd: number;
  overBudget: boolean;
  projectedOverBudget: boolean;
}

/**
 * Calcula proyecciones de crecimiento (3 y 12 meses), días estimados hasta llenar
 * la cuota y alertas de gasto mensual en R2.
 */
export function computeStorageProjection(input: StorageProjectionInput): StorageProjectionResult {
  const usedBytes = Math.max(0, input.usedBytes);
  const maxBytes = Math.max(0, input.maxBytes);
  const last30DaysBytes = Math.max(0, input.last30DaysBytes);
  const budgetAlertUsd =
    input.budgetAlertUsd != null &&
    Number.isFinite(input.budgetAlertUsd) &&
    input.budgetAlertUsd >= 0
      ? input.budgetAlertUsd
      : DEFAULT_MONTHLY_BUDGET_ALERT_USD;

  const costOpts: R2CostOptions = {
    freeTierBytes: input.freeTierBytes,
    pricePerGbMonthUsd: input.pricePerGbMonthUsd,
  };

  const projectedBytes3m = usedBytes + last30DaysBytes * 3;
  const projectedBytes12m = usedBytes + last30DaysBytes * 12;

  let daysUntilQuotaFull: number | null = null;
  if (maxBytes > 0) {
    if (usedBytes >= maxBytes) {
      daysUntilQuotaFull = 0;
    } else if (last30DaysBytes > 0) {
      daysUntilQuotaFull = Math.floor(((maxBytes - usedBytes) / last30DaysBytes) * 30);
    }
  }

  const currentMonthlyUsd = estimateR2MonthlyCostUsd(usedBytes, costOpts);
  const projected3mMonthlyUsd = estimateR2MonthlyCostUsd(projectedBytes3m, costOpts);
  const projected12mMonthlyUsd = estimateR2MonthlyCostUsd(projectedBytes12m, costOpts);

  return {
    projectedBytes3m,
    projectedBytes12m,
    daysUntilQuotaFull,
    currentMonthlyUsd,
    projected3mMonthlyUsd,
    projected12mMonthlyUsd,
    budgetAlertUsd,
    overBudget: budgetAlertUsd > 0 && currentMonthlyUsd >= budgetAlertUsd,
    projectedOverBudget: budgetAlertUsd > 0 && projected12mMonthlyUsd >= budgetAlertUsd,
  };
}
