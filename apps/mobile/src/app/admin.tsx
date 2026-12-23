import {
  ADMIN_EMAIL,
  type AdminStorageRow,
  BYTES_PER_GIB,
  estimateR2MonthlyCostUsd,
  QUOTA_PRESETS_GB,
} from "@photos/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { router } from "expo-router";
import { AlertTriangle, ChevronLeft, RefreshCw, SlidersHorizontal } from "lucide-react-native";
import { useState } from "react";
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Modal,
  Platform,
  Pressable,
  RefreshControl,
  Text,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { toast } from "sonner-native";
import { api } from "../api/client";
import { useSession } from "../auth/client";
import { t } from "../i18n/es";
import { formatBytes, formatUsd } from "../lib/format";
import { Button, Card, Field } from "../ui";

/**
 * Panel de administración de R2. Solo llega quien ya es admin
 * (la entrada en Ajustes está condicionada por email) y el API re-valida
 * contra ADMIN_EMAIL del Worker — esta pantalla es solo la vista.
 */
export default function AdminScreen() {
  const qc = useQueryClient();
  const { data: session } = useSession();
  const isAdmin = Boolean(ADMIN_EMAIL && session?.user.email === ADMIN_EMAIL);
  const query = useQuery({
    queryKey: ["admin-storage"],
    queryFn: api.adminStorage,
    enabled: isAdmin,
  });
  const data = query.data;

  const [editingRow, setEditingRow] = useState<AdminStorageRow | null>(null);
  const [quotaGbInput, setQuotaGbInput] = useState("");

  const reconcileMutation = useMutation({
    mutationFn: (userId: string) => api.adminReconcile(userId),
    onSuccess: () => {
      toast.success(t.admin.reconcileSuccess);
      void query.refetch();
    },
    onError: (err: Error) => {
      toast.error(err.message || t.admin.reconcileError);
    },
  });

  const quotaMutation = useMutation({
    mutationFn: ({ userId, maxBytes }: { userId: string; maxBytes: number }) =>
      api.adminUpdateQuota(userId, maxBytes),
    onSuccess: () => {
      toast.success(t.admin.quotaUpdated);
      setEditingRow(null);
      void query.refetch();
      void qc.invalidateQueries({ queryKey: ["storage"] });
      void qc.invalidateQueries({ queryKey: ["storage-breakdown"] });
      void qc.invalidateQueries({ queryKey: ["stats"] });
    },
    onError: (err: Error) => {
      toast.error(err.message || t.admin.quotaUpdateError);
    },
  });

  const handleReconcile = (userId: string, email: string) => {
    const msg = t.admin.reconcileConfirm(email);
    if (Platform.OS === "web") {
      if (typeof window !== "undefined" && window.confirm(msg)) {
        reconcileMutation.mutate(userId);
      }
    } else {
      Alert.alert(t.admin.reconcile, msg, [
        { text: "Cancelar", style: "cancel" },
        {
          text: "Reconciliar",
          onPress: () => reconcileMutation.mutate(userId),
        },
      ]);
    }
  };

  const openQuotaEditor = (row: AdminStorageRow) => {
    setEditingRow(row);
    const currentGb = Math.max(1, Math.round(row.maxBytes / BYTES_PER_GIB));
    setQuotaGbInput(String(currentGb));
  };

  const parsedGb = Number(quotaGbInput);
  const validGb = Number.isFinite(parsedGb) && parsedGb >= 1 && parsedGb <= 10240;

  const submitQuota = () => {
    if (!editingRow?.userId || !validGb) return;
    quotaMutation.mutate({
      userId: editingRow.userId,
      maxBytes: Math.round(parsedGb * BYTES_PER_GIB),
    });
  };

  return (
    <SafeAreaView className="flex-1 bg-neutral-50 dark:bg-black" edges={["top", "bottom"]}>
      <View className="flex-row items-center px-4 py-3 gap-2">
        <Pressable onPress={() => router.back()} accessibilityLabel="volver" hitSlop={12}>
          <ChevronLeft size={26} color="#737373" />
        </Pressable>
        <Text className="text-2xl font-bold text-neutral-900 dark:text-white">{t.admin.title}</Text>
      </View>

      {!isAdmin ? (
        <View className="flex-1 items-center justify-center px-6">
          <Text className="text-base text-neutral-500">{t.admin.restricted}</Text>
        </View>
      ) : (
        <FlatList
          data={data?.rows ?? []}
          keyExtractor={(r) => r.email}
          refreshControl={
            <RefreshControl
              refreshing={query.isRefetching}
              onRefresh={() => void query.refetch()}
            />
          }
          ListHeaderComponent={
            <View>
              {data ? (
                <View className="px-5 pt-2 pb-4 gap-2">
                  <Card className="gap-1.5">
                    <View className="flex-row items-center justify-between">
                      <Text className="text-xs font-semibold text-neutral-400 uppercase">
                        {t.admin.monthlyCostLabel}
                      </Text>
                      <Text className="text-base font-bold text-neutral-900 dark:text-white">
                        {formatUsd(data.totalEstimatedMonthlyCostUsd)}/mes
                      </Text>
                    </View>
                    <Text className="text-xs text-neutral-500">
                      {formatBytes(data.totalUsedBytes)} totales · {data.userCount} usuarios · aviso
                      en {formatUsd(data.budgetAlertUsd)}/mes
                    </Text>
                    {data.overBudget ? (
                      <View className="flex-row items-center gap-1.5 pt-1">
                        <AlertTriangle size={14} color="#d97706" />
                        <Text className="text-xs font-medium text-amber-700 dark:text-amber-400">
                          {t.admin.budgetAlertExceeded(formatUsd(data.budgetAlertUsd))}
                        </Text>
                      </View>
                    ) : null}
                  </Card>
                </View>
              ) : null}

              <View className="flex-row items-center px-5 py-2 border-b border-neutral-200 dark:border-neutral-800">
                <Text className="flex-1 text-xs font-semibold text-neutral-400 uppercase">
                  {t.admin.email}
                </Text>
                <Text className="w-20 text-right text-xs font-semibold text-neutral-400 uppercase">
                  {t.admin.used}
                </Text>
                <Text className="w-16 text-right text-xs font-semibold text-neutral-400 uppercase">
                  {t.admin.quota}
                </Text>
                <View className="w-16" />
              </View>
            </View>
          }
          renderItem={({ item }) => (
            <View className="flex-row items-center px-5 py-3 border-b border-neutral-100 dark:border-neutral-900">
              <View className="flex-1 pr-2">
                <Text className="text-sm text-neutral-900 dark:text-white" numberOfLines={1}>
                  {item.email}
                </Text>
                <Text className="text-xs text-neutral-400">
                  {item.mediaCount} medios · {item.usedPercent}%
                </Text>
              </View>
              <Text className="w-20 text-right text-sm text-neutral-600 dark:text-neutral-300">
                {formatBytes(item.usedBytes)}
              </Text>
              <Text className="w-16 text-right text-sm text-neutral-600 dark:text-neutral-300">
                {formatBytes(item.maxBytes)}
              </Text>
              <View className="w-16 flex-row items-center justify-end gap-1">
                {item.userId ? (
                  <>
                    <Pressable
                      onPress={() => openQuotaEditor(item)}
                      accessibilityLabel={t.admin.editQuota}
                      hitSlop={8}
                      className="p-1.5"
                    >
                      <SlidersHorizontal size={15} color="#6366f1" />
                    </Pressable>
                    <Pressable
                      onPress={() => item.userId && handleReconcile(item.userId, item.email)}
                      disabled={
                        reconcileMutation.isPending && reconcileMutation.variables === item.userId
                      }
                      accessibilityLabel={t.admin.reconcile}
                      hitSlop={8}
                      className="p-1.5"
                    >
                      {reconcileMutation.isPending &&
                      reconcileMutation.variables === item.userId ? (
                        <ActivityIndicator size="small" color="#737373" />
                      ) : (
                        <RefreshCw size={15} color="#737373" />
                      )}
                    </Pressable>
                  </>
                ) : null}
              </View>
            </View>
          )}
          ListEmptyComponent={
            <Text className="text-sm text-neutral-500 text-center py-8">
              {query.isPending ? "…" : t.admin.empty}
            </Text>
          }
          ListFooterComponent={
            data ? (
              <View className="flex-row px-5 py-3">
                <Text className="flex-1 text-sm font-semibold text-neutral-900 dark:text-white">
                  {t.admin.total(data.userCount)}
                </Text>
                <Text className="text-sm font-semibold text-neutral-900 dark:text-white">
                  {formatBytes(data.totalUsedBytes)}
                </Text>
              </View>
            ) : null
          }
        />
      )}

      <Modal
        visible={Boolean(editingRow)}
        transparent
        animationType="fade"
        onRequestClose={() => {
          if (!quotaMutation.isPending) setEditingRow(null);
        }}
      >
        <View className="flex-1 items-center justify-center bg-black/60 px-6">
          <Card className="w-full max-w-md gap-4">
            <View className="gap-1">
              <Text className="text-lg font-semibold text-neutral-900 dark:text-white">
                {t.admin.editQuota}
              </Text>
              <Text className="text-xs text-neutral-500" numberOfLines={1}>
                {editingRow?.email}
              </Text>
            </View>

            <View className="flex-row flex-wrap gap-2">
              {QUOTA_PRESETS_GB.map((gb) => {
                const selected = Number(quotaGbInput) === gb;
                const label = gb >= 1024 ? `${gb / 1024} TB` : `${gb} GB`;
                return (
                  <Pressable
                    key={gb}
                    onPress={() => setQuotaGbInput(String(gb))}
                    className={`px-3 py-1.5 rounded-full border ${
                      selected
                        ? "bg-indigo-600 border-indigo-600"
                        : "bg-neutral-100 dark:bg-neutral-800 border-neutral-200 dark:border-neutral-700"
                    }`}
                  >
                    <Text
                      className={`text-xs font-semibold ${
                        selected ? "text-white" : "text-neutral-700 dark:text-neutral-300"
                      }`}
                    >
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <Field
              label="Cuota en GB (1 – 10240)"
              value={quotaGbInput}
              onChangeText={(txt) => setQuotaGbInput(txt.replace(/[^0-9]/g, ""))}
              keyboardType="numeric"
              placeholder="200"
            />

            {validGb ? (
              <Text className="text-xs text-neutral-500">
                Si se llena al 100%: ~
                {formatUsd(estimateR2MonthlyCostUsd(parsedGb * BYTES_PER_GIB))}/mes en R2
              </Text>
            ) : (
              <Text className="text-xs text-red-500">Introduce un valor entre 1 y 10240 GB.</Text>
            )}

            <Button
              label="Guardar cuota"
              loading={quotaMutation.isPending}
              disabled={!validGb || quotaMutation.isPending}
              onPress={submitQuota}
            />
            <Button
              label="Cancelar"
              variant="ghost"
              disabled={quotaMutation.isPending}
              onPress={() => setEditingRow(null)}
            />
          </Card>
        </View>
      </Modal>
    </SafeAreaView>
  );
}
