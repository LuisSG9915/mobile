import {
  ADMIN_EMAIL,
  BYTES_PER_GIB,
  estimateR2MonthlyCostUsd,
  QUOTA_PRESETS_GB,
} from "@photos/shared";
import { useQuery } from "@tanstack/react-query";
import { router } from "expo-router";
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Database,
  DollarSign,
  Film,
  Image as ImageIcon,
  Trash2,
  TrendingUp,
} from "lucide-react-native";
import { useState } from "react";
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { api } from "../api/client";
import { useSession } from "../auth/client";
import { t } from "../i18n/es";
import { formatBytes, formatUsd } from "../lib/format";
import { Button, Card } from "../ui";

const SIMULATOR_PRESETS_GB = QUOTA_PRESETS_GB.filter((gb) => gb >= 50);

function pctOf(part: number, total: number): number {
  if (total <= 0 || part <= 0) return 0;
  return Math.min(100, Math.round((part / total) * 1000) / 10);
}

export default function StorageScreen() {
  const { data: session } = useSession();
  const isAdmin = Boolean(ADMIN_EMAIL && session?.user.email === ADMIN_EMAIL);
  const [simulatedGb, setSimulatedGb] = useState<number>(100);

  const query = useQuery({
    queryKey: ["storage-breakdown"],
    queryFn: api.userStorageBreakdown,
  });
  const data = query.data;

  const freeBytes = data ? Math.max(0, data.maxBytes - data.usedBytes) : 0;
  const isQuotaCritical = (data?.usedPercent ?? 0) >= 95;
  const isQuotaWarning = !isQuotaCritical && (data?.usedPercent ?? 0) >= 80;

  // Anchos de barra segmentada relativos a la cuota (o al total usado si excede cuota)
  const barDenominator = data ? Math.max(data.maxBytes, data.usedBytes, 1) : 1;
  const photosBarPct = data ? Math.min(100, (data.photos.bytes / barDenominator) * 100) : 0;
  const videosBarPct = data
    ? Math.min(100 - photosBarPct, (data.videos.bytes / barDenominator) * 100)
    : 0;
  const trashBarPct = data
    ? Math.min(100 - photosBarPct - videosBarPct, (data.trash.bytes / barDenominator) * 100)
    : 0;

  const simulatedBytes = simulatedGb * BYTES_PER_GIB;
  const simulatedCostUsd = estimateR2MonthlyCostUsd(simulatedBytes);
  const simulatedExceedsQuota = data ? simulatedBytes > data.maxBytes : false;

  return (
    <SafeAreaView className="flex-1 bg-neutral-50 dark:bg-black" edges={["top", "bottom"]}>
      <View className="flex-row items-center px-4 py-3 gap-2">
        <Pressable onPress={() => router.back()} accessibilityLabel="volver" hitSlop={12}>
          <ChevronLeft size={26} color="#737373" />
        </Pressable>
        <Text className="text-2xl font-bold text-neutral-900 dark:text-white">
          {t.storagePanel.title}
        </Text>
      </View>

      {query.isPending ? (
        <View className="flex-1 items-center justify-center">
          <ActivityIndicator color="#4f46e5" />
        </View>
      ) : query.isError || !data ? (
        <View className="flex-1 items-center justify-center px-6 gap-4">
          <Text className="text-sm text-neutral-500 text-center">
            No se pudo cargar el desglose de almacenamiento.
          </Text>
          <Button label="Reintentar" variant="ghost" onPress={() => void query.refetch()} />
        </View>
      ) : (
        <ScrollView
          contentContainerClassName="px-5 py-4 gap-4 pb-10"
          refreshControl={
            <RefreshControl
              refreshing={query.isRefetching}
              onRefresh={() => void query.refetch()}
            />
          }
        >
          {/* Alertas de cuota y presupuesto */}
          {isQuotaCritical || isQuotaWarning ? (
            <Card
              className={`gap-1.5 border ${
                isQuotaCritical
                  ? "border-red-300 dark:border-red-900 bg-red-50/70 dark:bg-red-950/30"
                  : "border-amber-300 dark:border-amber-900 bg-amber-50/70 dark:bg-amber-950/30"
              }`}
            >
              <View className="flex-row items-center gap-2">
                <AlertTriangle size={16} color={isQuotaCritical ? "#dc2626" : "#d97706"} />
                <Text
                  className={`text-sm font-semibold ${
                    isQuotaCritical
                      ? "text-red-700 dark:text-red-400"
                      : "text-amber-700 dark:text-amber-400"
                  }`}
                >
                  {isQuotaCritical
                    ? t.storagePanel.quotaCriticalTitle
                    : t.storagePanel.quotaWarningTitle}{" "}
                  ({data.usedPercent}%)
                </Text>
              </View>
              <Text className="text-xs text-neutral-600 dark:text-neutral-300 leading-relaxed">
                {t.storagePanel.quotaWarningBody}
              </Text>
            </Card>
          ) : null}

          {data.cost.overBudget || data.cost.projectedOverBudget ? (
            <Card className="gap-1.5 border border-amber-300 dark:border-amber-900 bg-amber-50/70 dark:bg-amber-950/30">
              <View className="flex-row items-center gap-2">
                <DollarSign size={16} color="#d97706" />
                <Text className="text-sm font-semibold text-amber-700 dark:text-amber-400">
                  {t.storagePanel.budgetWarningTitle}
                </Text>
              </View>
              <Text className="text-xs text-neutral-600 dark:text-neutral-300 leading-relaxed">
                {data.cost.overBudget
                  ? t.storagePanel.budgetWarningBody(
                      formatUsd(data.cost.currentMonthlyUsd),
                      formatUsd(data.cost.budgetAlertUsd),
                    )
                  : t.storagePanel.projectedBudgetWarningBody(
                      formatUsd(data.cost.projected12mMonthlyUsd),
                      formatUsd(data.cost.budgetAlertUsd),
                    )}
              </Text>
            </Card>
          ) : null}

          {/* Resumen de cuota y barra segmentada */}
          <Card className="gap-3">
            <View className="flex-row items-center justify-between">
              <Text className="text-xs font-semibold text-neutral-400 uppercase">
                {t.storagePanel.quotaSection}
              </Text>
              <Text className="text-xs font-semibold text-neutral-500">{data.usedPercent}%</Text>
            </View>

            <View className="flex-row items-baseline justify-between">
              <Text className="text-2xl font-bold text-neutral-900 dark:text-white">
                {t.storagePanel.usedOf(formatBytes(data.usedBytes), formatBytes(data.maxBytes))}
              </Text>
            </View>

            <View className="h-3 rounded-full bg-neutral-200 dark:bg-neutral-800 overflow-hidden flex-row">
              {photosBarPct > 0 ? (
                <View className="h-full bg-indigo-500" style={{ width: `${photosBarPct}%` }} />
              ) : null}
              {videosBarPct > 0 ? (
                <View className="h-full bg-amber-500" style={{ width: `${videosBarPct}%` }} />
              ) : null}
              {trashBarPct > 0 ? (
                <View className="h-full bg-rose-500" style={{ width: `${trashBarPct}%` }} />
              ) : null}
            </View>

            <View className="flex-row flex-wrap items-center justify-between gap-2">
              <Text className="text-xs text-neutral-500">
                {t.storagePanel.available(formatBytes(freeBytes))}
              </Text>
              {data.reservedBytes > 0 ? (
                <Text className="text-xs text-indigo-600 dark:text-indigo-400">
                  {t.storagePanel.reserved(formatBytes(data.reservedBytes))}
                </Text>
              ) : null}
            </View>
          </Card>

          {/* Desglose por tipo y papelera */}
          <Card className="gap-3">
            <Text className="text-xs font-semibold text-neutral-400 uppercase">
              {t.storagePanel.breakdownSection}
            </Text>

            <View className="flex-row items-center justify-between py-1.5 border-b border-neutral-100 dark:border-neutral-800">
              <View className="flex-row items-center gap-2.5">
                <View className="w-2.5 h-2.5 rounded-full bg-indigo-500" />
                <ImageIcon size={16} color="#6366f1" />
                <View>
                  <Text className="text-sm font-medium text-neutral-900 dark:text-white">
                    {t.storagePanel.photos}
                  </Text>
                  <Text className="text-xs text-neutral-400">
                    {data.photos.count} elementos · {pctOf(data.photos.bytes, data.usedBytes)}%
                  </Text>
                </View>
              </View>
              <Text className="text-sm font-semibold text-neutral-900 dark:text-white">
                {formatBytes(data.photos.bytes)}
              </Text>
            </View>

            <View className="flex-row items-center justify-between py-1.5 border-b border-neutral-100 dark:border-neutral-800">
              <View className="flex-row items-center gap-2.5">
                <View className="w-2.5 h-2.5 rounded-full bg-amber-500" />
                <Film size={16} color="#f59e0b" />
                <View>
                  <Text className="text-sm font-medium text-neutral-900 dark:text-white">
                    {t.storagePanel.videos}
                  </Text>
                  <Text className="text-xs text-neutral-400">
                    {data.videos.count} elementos · {pctOf(data.videos.bytes, data.usedBytes)}%
                  </Text>
                </View>
              </View>
              <Text className="text-sm font-semibold text-neutral-900 dark:text-white">
                {formatBytes(data.videos.bytes)}
              </Text>
            </View>

            <View className="flex-row items-center justify-between py-1.5">
              <View className="flex-row items-center gap-2.5">
                <View className="w-2.5 h-2.5 rounded-full bg-rose-500" />
                <Trash2 size={16} color="#f43f5e" />
                <View>
                  <Text className="text-sm font-medium text-neutral-900 dark:text-white">
                    {t.storagePanel.trash}
                  </Text>
                  <Text className="text-xs text-neutral-400">
                    {data.trash.count} elementos · {pctOf(data.trash.bytes, data.usedBytes)}%
                  </Text>
                </View>
              </View>
              <Text className="text-sm font-semibold text-neutral-900 dark:text-white">
                {formatBytes(data.trash.bytes)}
              </Text>
            </View>

            {data.derivativesBytes > 0 ? (
              <Text className="text-xs text-neutral-400">
                {t.storagePanel.derivativesHint(formatBytes(data.derivativesBytes))}
              </Text>
            ) : null}

            {data.trash.count > 0 ? (
              <Button
                label={`${t.storagePanel.emptyTrashCta} (${formatBytes(data.trash.bytes)})`}
                variant="ghost"
                onPress={() => router.push("/trash")}
              />
            ) : null}
          </Card>

          {/* Coste real estimado en R2 y proyección */}
          <Card className="gap-3">
            <View className="flex-row items-center gap-2">
              <TrendingUp size={16} color="#10b981" />
              <Text className="text-xs font-semibold text-neutral-400 uppercase">
                {t.storagePanel.costSection}
              </Text>
            </View>

            <View className="flex-row items-baseline justify-between">
              <Text className="text-sm text-neutral-600 dark:text-neutral-300">
                {t.storagePanel.currentCost}
              </Text>
              <Text className="text-xl font-bold text-neutral-900 dark:text-white">
                {formatUsd(data.cost.currentMonthlyUsd)}/mes
              </Text>
            </View>

            <Text className="text-xs text-neutral-400">
              {data.cost.currentMonthlyUsd === 0
                ? `${t.storagePanel.freeTierNote} · ${t.storagePanel.pricingFormula}`
                : t.storagePanel.pricingFormula}
            </Text>

            <View className="border-t border-neutral-100 dark:border-neutral-800 pt-3 gap-2">
              <Text className="text-xs font-semibold text-neutral-400 uppercase">
                {t.storagePanel.growthSection}
              </Text>

              <View className="flex-row justify-between">
                <Text className="text-sm text-neutral-600 dark:text-neutral-300">
                  {t.storagePanel.last30Days}
                </Text>
                <Text className="text-sm font-medium text-neutral-900 dark:text-white">
                  +{formatBytes(data.growth.last30DaysBytes)} ({data.growth.last30DaysCount})
                </Text>
              </View>

              <View className="flex-row justify-between">
                <Text className="text-sm text-neutral-600 dark:text-neutral-300">
                  {t.storagePanel.projection3m}
                </Text>
                <Text className="text-sm font-medium text-neutral-900 dark:text-white">
                  {formatBytes(data.growth.projectedBytes3m)} ·{" "}
                  {formatUsd(data.cost.projected3mMonthlyUsd)}/mes
                </Text>
              </View>

              <View className="flex-row justify-between">
                <Text className="text-sm text-neutral-600 dark:text-neutral-300">
                  {t.storagePanel.projection12m}
                </Text>
                <Text className="text-sm font-medium text-neutral-900 dark:text-white">
                  {formatBytes(data.growth.projectedBytes12m)} ·{" "}
                  {formatUsd(data.cost.projected12mMonthlyUsd)}/mes
                </Text>
              </View>

              <Text className="text-xs text-neutral-500 pt-1">
                {data.growth.daysUntilQuotaFull != null
                  ? t.storagePanel.daysUntilFull(data.growth.daysUntilQuotaFull)
                  : t.storagePanel.noGrowthYet}
              </Text>
            </View>
          </Card>

          {/* Simulador rápido de coste para migración */}
          <Card className="gap-3">
            <Text className="text-xs font-semibold text-neutral-400 uppercase">
              {t.storagePanel.simulatorTitle}
            </Text>
            <Text className="text-xs text-neutral-500">{t.storagePanel.simulatorHint}</Text>
            <View className="flex-row flex-wrap gap-2">
              {SIMULATOR_PRESETS_GB.map((gb) => {
                const active = simulatedGb === gb;
                const label = gb >= 1024 ? `${gb / 1024} TB` : `${gb} GB`;
                return (
                  <Pressable
                    key={gb}
                    onPress={() => setSimulatedGb(gb)}
                    className={`px-3 py-1.5 rounded-full border ${
                      active
                        ? "bg-indigo-600 border-indigo-600"
                        : "bg-neutral-100 dark:bg-neutral-800 border-neutral-200 dark:border-neutral-700"
                    }`}
                  >
                    <Text
                      className={`text-xs font-semibold ${
                        active ? "text-white" : "text-neutral-700 dark:text-neutral-300"
                      }`}
                    >
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <View className="flex-row items-center justify-between pt-1">
              <Text className="text-sm text-neutral-600 dark:text-neutral-300">
                Coste R2 ({simulatedGb >= 1024 ? `${simulatedGb / 1024} TB` : `${simulatedGb} GB`})
              </Text>
              <Text className="text-base font-bold text-neutral-900 dark:text-white">
                ~{formatUsd(simulatedCostUsd)}/mes
              </Text>
            </View>
            {simulatedExceedsQuota ? (
              <Text className="text-xs text-amber-600 dark:text-amber-400">
                Supera tu cuota actual ({formatBytes(data.maxBytes)}). Ajusta la cuota antes de
                migrar para evitar que la importación se corte.
              </Text>
            ) : (
              <Text className="text-xs text-emerald-600 dark:text-emerald-400">
                Cabe dentro de tu cuota actual ({formatBytes(data.maxBytes)}).
              </Text>
            )}
          </Card>

          {isAdmin ? (
            <Pressable onPress={() => router.push("/admin")} accessibilityRole="button">
              <Card className="flex-row items-center justify-between">
                <View className="flex-row items-center gap-3">
                  <Database size={18} color="#6366f1" />
                  <Text className="text-sm font-semibold text-neutral-900 dark:text-white">
                    {t.storagePanel.manageQuotasAdmin}
                  </Text>
                </View>
                <ChevronRight size={18} color="#a3a3a3" />
              </Card>
            </Pressable>
          ) : null}
        </ScrollView>
      )}
    </SafeAreaView>
  );
}
