import { BYTES_PER_GIB, computeStorageProjection, estimateR2MonthlyCostUsd } from "@photos/shared";
import { describe, expect, it } from "vitest";
import { formatUsd } from "./format";

describe("storage-cost (R2)", () => {
  it("estima 0 USD hasta 10 GB y ~0.015 USD/GB/mes después", () => {
    expect(estimateR2MonthlyCostUsd(0)).toBe(0);
    expect(estimateR2MonthlyCostUsd(10 * BYTES_PER_GIB)).toBe(0);
    expect(estimateR2MonthlyCostUsd(20 * BYTES_PER_GIB)).toBe(0.15);
    expect(estimateR2MonthlyCostUsd(100 * BYTES_PER_GIB)).toBe(1.35);
    expect(estimateR2MonthlyCostUsd(200 * BYTES_PER_GIB)).toBe(2.85);
    expect(estimateR2MonthlyCostUsd(500 * BYTES_PER_GIB)).toBe(7.35);
  });

  it("calcula proyecciones, días hasta llenar cuota y alertas de presupuesto", () => {
    const res = computeStorageProjection({
      usedBytes: 100 * BYTES_PER_GIB,
      maxBytes: 200 * BYTES_PER_GIB,
      last30DaysBytes: 20 * BYTES_PER_GIB,
      budgetAlertUsd: 5,
    });
    expect(res.currentMonthlyUsd).toBe(1.35);
    expect(res.projectedBytes3m).toBe(160 * BYTES_PER_GIB);
    expect(res.projectedBytes12m).toBe(340 * BYTES_PER_GIB);
    expect(res.projected3mMonthlyUsd).toBe(2.25);
    expect(res.projected12mMonthlyUsd).toBe(4.95);
    expect(res.daysUntilQuotaFull).toBe(150);
    expect(res.overBudget).toBe(false);
    expect(res.projectedOverBudget).toBe(false);

    const over = computeStorageProjection({
      usedBytes: 400 * BYTES_PER_GIB,
      maxBytes: 500 * BYTES_PER_GIB,
      last30DaysBytes: 0,
      budgetAlertUsd: 5,
    });
    expect(over.currentMonthlyUsd).toBe(5.85);
    expect(over.daysUntilQuotaFull).toBeNull();
    expect(over.overBudget).toBe(true);
    expect(over.projectedOverBudget).toBe(true);
  });

  it("formatea importes USD con dos decimales", () => {
    expect(formatUsd(0)).toBe("$0.00 USD");
    expect(formatUsd(2.85)).toBe("$2.85 USD");
  });
});
