import { useQuery } from "@tanstack/react-query";
import { router } from "expo-router";
import {
  AlertCircle,
  CloudOff,
  Folder,
  FolderInput,
  HardDrive,
  RotateCcw,
} from "lucide-react-native";
import { useMemo, useState } from "react";
import { Alert, Linking, Platform, ScrollView, Switch, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { toast } from "sonner-native";
import { api } from "../../api/client";
import { resendVerificationEmail, useSession } from "../../auth/client";
import { t } from "../../i18n/es";
import { isHuaweiFamily, resolveBackupStatus } from "../../lib/backup-status";
import { useQueueEvents, useThrottledQueueTick } from "../../lib/events";
import { formatBytes, formatDuration, formatRelative } from "../../lib/format";
import { freeSyncedSpace, getSyncedLocal } from "../../lib/free-space";
import { useSettings, useSyncProgress } from "../../lib/store";
import { useMediaAccess } from "../../lib/use-media-access";
import {
  getFailed,
  getLastScanTs,
  getQueueStats,
  isBackupConfigured,
  isBackupPaused,
  kvGet,
  kvSet,
  needsEmailVerification,
  retryFailed,
  setBackupConfigured,
  setBackupPaused,
  setNeedsEmailVerification,
} from "../../queue/db";
import { requestMediaPermissions, requestNotificationPermission } from "../../queue/permissions";
import { isRunning } from "../../queue/processor";
import { runBackupPass } from "../../queue/runner";
import { Button, Card, ProgressRing } from "../../ui";
import { pickAndEnqueue } from "../../web/files";

const isWeb = Platform.OS === "web";
const BATTERY_GUIDE_KEY = "battery_guide_done";

function androidManufacturer(): string | undefined {
  return Platform.OS === "android" ? Platform.constants.Manufacturer : undefined;
}

export default function BackupScreen() {
  // La cola emite ~7 veces por archivo. Throttle en la suscripción: la
  // pantalla se re-renderiza ~2.5 Hz y no en cada transición.
  const tick = useThrottledQueueTick(400);
  const { data: session } = useSession();
  const { wifiOnly, includeVideos, setWifiOnly, setIncludeVideos, syncedAlbumIds } = useSettings();
  const [scanning, setScanning] = useState(false);
  const [pickWarning, setPickWarning] = useState<string | null>(null);

  // Lecturas SQLite (stats, fallidos y sobre todo getSyncedLocal, que escanea
  // hasta 2000 filas) memorizadas por tick: antes se repetían en cada render,
  // incluidos los ticks de bytes del store de progreso.
  const stats = useMemo(() => getQueueStats(), [tick]);
  const failed = useMemo(() => getFailed(), [tick]);
  const sync = useSyncProgress();
  // En web no hay copia local que liberar (el blob se borra al terminar).
  const syncedLocal = useMemo(
    () => (isWeb ? { assetIds: [], totalBytes: 0 } : getSyncedLocal()),
    [tick],
  );
  const lastCheck = getLastScanTs();
  // La última subida la confirma el servidor; escanear el teléfono no es respaldar.
  const remoteStats = useQuery({ queryKey: ["stats"], queryFn: api.stats });
  const lastBackup = remoteStats.data?.lastUploadAt;
  // Mientras se lee el permiso no se afirma nada malo: el aviso aparece al resolverse.
  const access = useMediaAccess();
  const [batteryGuide, setBatteryGuide] = useState(
    () => Platform.OS === "android" && kvGet(BATTERY_GUIDE_KEY) !== "1",
  );
  const progress = stats.total ? stats.done / stats.total : 0;
  const running = isRunning();
  const paused = isBackupPaused();
  const needsVerification = needsEmailVerification();
  const noAlbumsSelected = !isWeb && Array.isArray(syncedAlbumIds) && syncedAlbumIds.length === 0;

  const resendVerification = async () => {
    const email = session?.user?.email;
    if (!email) {
      toast.error(t.backup.resendNeedsLogin);
      return;
    }
    const res = await resendVerificationEmail(email);
    if (res.ok) {
      toast.success(t.backup.verifyResent(email));
    } else {
      toast.error(res.error ?? t.backup.verifyResendFailed);
    }
  };

  const togglePause = () => {
    if (paused) {
      // Contexto claro para el permiso: el progreso se mostrará en una
      // notificación mientras la app esté en segundo plano.
      void requestNotificationPermission();
      // El aviso de verificación puede haber quedado viejo (se verificó desde
      // el correo u otro dispositivo). Si el correo sigue sin verificar, el
      // próximo /init lo vuelve a marcar.
      setNeedsEmailVerification(false);
      setBackupPaused(false);
      setBackupConfigured(true);
      useQueueEvents.getState().emit();
      void runBackupPass().catch(() => {});
    } else {
      // El item en vuelo termina; el procesador frena en el siguiente.
      setBackupPaused(true);
      useQueueEvents.getState().emit();
    }
  };

  const freeSpace = () => {
    const { assetIds, totalBytes } = getSyncedLocal();
    if (!assetIds.length) return;
    const size = formatBytes(totalBytes);
    Alert.alert(t.backup.freeSpace, t.backup.freeSpaceConfirm(assetIds.length, size), [
      { text: "Cancelar", style: "cancel" },
      {
        text: t.backup.freeSpace,
        style: "destructive",
        onPress: () => {
          void freeSyncedSpace().then((n) => {
            if (n > 0) toast.success(t.backup.freed(n, size));
          });
        },
      },
    ]);
  };

  const status = resolveBackupStatus({
    paused,
    access: access ?? "all",
    noAlbumsSelected,
    running,
    wifiOnly,
    pending: stats.pending,
    failed: stats.failed,
  });
  const statusText = {
    paused: t.backup.paused,
    no_access: t.backup.noAccessStatus,
    no_albums: "Sin álbumes seleccionados para sincronizar",
    uploading: t.backup.uploading(`${stats.pending} pendientes`),
    waiting_wifi: t.backup.waitingWifi,
    queued: t.backup.queued(stats.pending),
    failed: t.backup.failedStatus(stats.failed),
    limited_access: t.backup.limitedStatus,
    up_to_date: t.backup.allDone,
  }[status];

  return (
    <SafeAreaView className="flex-1 bg-neutral-50 dark:bg-black" edges={["top"]}>
      <ScrollView contentContainerClassName="px-5 py-6 gap-5">
        <Text className="text-3xl font-bold text-neutral-900 dark:text-white">
          {t.backup.title}
        </Text>

        {!isBackupConfigured() ? (
          <Card className="gap-3 border border-amber-200 dark:border-amber-800 bg-amber-50/40 dark:bg-amber-950/20">
            <Text className="text-base font-semibold text-amber-800 dark:text-amber-300">
              Respaldo sin configurar
            </Text>
            <Text className="text-sm text-amber-700 dark:text-amber-400">
              {isWeb
                ? "El respaldo arranca pausado. Reanúdalo cuando quieras subir archivos."
                : "Elige qué álbumes sincronizar antes de empezar."}
            </Text>
            <Button
              label={isWeb ? "Reanudar respaldo" : "Configurar álbumes"}
              variant="ghost"
              onPress={() => {
                if (isWeb) {
                  setBackupPaused(false);
                  setBackupConfigured(true);
                  void runBackupPass().catch(() => {});
                } else {
                  router.push("/(tabs)/albums");
                }
              }}
            />
          </Card>
        ) : null}

        {access === "limited" || access === "none" ? (
          <Card className="gap-3 border border-amber-300/60 dark:border-amber-700/60">
            <View className="flex-row items-center gap-2">
              <AlertCircle size={16} color="#d97706" />
              <Text className="flex-1 text-base font-semibold text-neutral-900 dark:text-white">
                {access === "none" ? t.backup.accessNoneTitle : t.backup.accessLimitedTitle}
              </Text>
            </View>
            <Text className="text-sm text-neutral-500">
              {access === "none" ? t.backup.accessNoneBody : t.backup.accessLimitedBody}
            </Text>
            <Button label={t.backup.openSettings} onPress={() => void Linking.openSettings()} />
          </Card>
        ) : null}

        <Card className="items-center gap-4 py-6">
          {access === "limited" || access === "none" ? null : <ProgressRing progress={progress} />}
          <Text className="text-lg font-semibold text-neutral-900 dark:text-white text-center">
            {noAlbumsSelected
              ? "Sin álbumes en respaldo"
              : stats.total === 0
                ? "Nada en la cola de respaldo"
                : t.backup.synced(stats.done, stats.total)}
          </Text>
          <Text className="text-sm text-neutral-500 text-center">{statusText}</Text>
          {sync.status === "syncing" && (sync.totalBytes > 0 || sync.currentFileName) ? (
            <View className="w-full gap-1.5">
              {sync.totalBytes > 0 ? (
                <View className="h-1.5 rounded-full bg-neutral-200 dark:bg-neutral-800 overflow-hidden">
                  <View
                    className="h-full bg-accent rounded-full"
                    style={{
                      width: `${Math.min(100, (sync.bytesUploaded / sync.totalBytes) * 100)}%`,
                    }}
                  />
                </View>
              ) : null}
              <Text className="text-xs text-neutral-500 text-center" numberOfLines={1}>
                {sync.totalBytes > 0
                  ? t.syncP.bytes(formatBytes(sync.bytesUploaded), formatBytes(sync.totalBytes))
                  : ""}
                {sync.currentFileName
                  ? `${sync.totalBytes > 0 ? " · " : ""}${sync.currentFileName}`
                  : ""}
                {sync.currentPhase ? ` — ${t.syncP.phase(sync.currentPhase)}` : ""}
              </Text>
              {sync.bytesPerSecond > 0 ? (
                <Text className="text-xs text-neutral-400 text-center" numberOfLines={1}>
                  {t.syncP.rate(
                    formatBytes(sync.bytesPerSecond),
                    formatDuration(sync.etaSeconds != null ? sync.etaSeconds * 1000 : null),
                  )}
                </Text>
              ) : null}
            </View>
          ) : null}
          {lastBackup ? (
            <Text className="text-xs text-neutral-400">
              {t.backup.lastBackup(formatRelative(lastBackup))}
            </Text>
          ) : null}
          {!isWeb && lastCheck ? (
            <Text className="text-xs text-neutral-400">
              {t.backup.lastCheck(formatRelative(lastCheck))}
            </Text>
          ) : null}
          {paused || running || stats.pending > 0 ? (
            <View className="w-full">
              <Button
                label={paused ? t.backup.resume : t.backup.pause}
                variant="ghost"
                onPress={togglePause}
              />
            </View>
          ) : null}
        </Card>

        {needsVerification ? (
          <Card className="gap-3 border border-amber-300/60 dark:border-amber-700/60">
            <View className="flex-row items-center gap-2">
              <AlertCircle size={16} color="#d97706" />
              <Text className="text-base font-semibold text-neutral-900 dark:text-white">
                {t.backup.verifyNeededTitle}
              </Text>
            </View>
            <Text className="text-sm text-neutral-500">{t.backup.verifyNeededBody}</Text>
            <Button label={t.backup.verifyResend} variant="ghost" onPress={resendVerification} />
          </Card>
        ) : null}

        {!isWeb ? (
          <Card className="flex-row items-center justify-between py-3.5">
            <View className="flex-row items-center gap-3 flex-1 mr-2">
              <Folder size={18} color="#4f46e5" />
              <View className="flex-1">
                <Text className="text-sm font-semibold text-neutral-900 dark:text-white">
                  {syncedAlbumIds === null
                    ? "Respaldando todos los álbumes"
                    : syncedAlbumIds.length === 0
                      ? "Sin álbumes seleccionados"
                      : `Respaldando ${syncedAlbumIds.length} ${
                          syncedAlbumIds.length === 1 ? "álbum" : "álbumes"
                        }`}
                </Text>
                <Text className="text-xs text-neutral-500 mt-0.5">
                  {syncedAlbumIds === null
                    ? "Se sincroniza todo el carrete del dispositivo"
                    : syncedAlbumIds.length === 0
                      ? "Toca en Configurar para elegir qué álbumes respaldar"
                      : "Solo los álbumes que elegiste"}
                </Text>
              </View>
            </View>
            <Button
              label="Configurar"
              variant="ghost"
              size="sm"
              onPress={() => router.push("/(tabs)/albums")}
            />
          </Card>
        ) : null}

        <Card className="gap-4">
          {!isWeb ? (
            <View className="flex-row items-center justify-between">
              <View className="flex-1 pr-3">
                <Text className="text-base font-semibold text-neutral-900 dark:text-white">
                  {t.backup.wifiOnly}
                </Text>
                <Text className="text-sm text-neutral-500 mt-0.5">{t.backup.wifiOnlyHelp}</Text>
              </View>
              <Switch
                value={wifiOnly}
                onValueChange={setWifiOnly}
                accessibilityLabel={t.backup.wifiOnly}
              />
            </View>
          ) : null}
          <View className="flex-row items-center justify-between">
            <View className="flex-1 pr-3">
              <Text className="text-base font-semibold text-neutral-900 dark:text-white">
                {t.backup.includeVideos}
              </Text>
              <Text className="text-sm text-neutral-500 mt-0.5">{t.backup.includeVideosHelp}</Text>
            </View>
            <Switch
              value={includeVideos}
              onValueChange={setIncludeVideos}
              accessibilityLabel={t.backup.includeVideos}
            />
          </View>
        </Card>

        {batteryGuide ? (
          <Card className="gap-3">
            <Text className="text-base font-semibold text-neutral-900 dark:text-white">
              {t.backup.batteryTitle}
            </Text>
            <Text className="text-sm text-neutral-500">
              {isHuaweiFamily(androidManufacturer())
                ? t.backup.batteryBodyHuawei
                : t.backup.batteryBody}
            </Text>
            <Button
              label={t.backup.openSettings}
              variant="ghost"
              onPress={() => {
                // En Huawei/Honor «Inicio de aplicaciones» cuelga de los ajustes generales.
                if (isHuaweiFamily(androidManufacturer())) {
                  void Linking.sendIntent("android.settings.SETTINGS").catch(() =>
                    Linking.openSettings(),
                  );
                } else {
                  void Linking.openSettings();
                }
              }}
            />
            <Button
              label={t.backup.batteryDone}
              variant="ghost"
              onPress={() => {
                kvSet(BATTERY_GUIDE_KEY, "1");
                setBatteryGuide(false);
              }}
            />
          </Card>
        ) : null}

        {access === "all" && syncedLocal.assetIds.length > 0 ? (
          <Card className="gap-3">
            <View className="flex-row items-center gap-2">
              <HardDrive size={16} color="#4f46e5" />
              <Text className="text-base font-semibold text-neutral-900 dark:text-white">
                {t.backup.freeSpace}
              </Text>
            </View>
            <Text className="text-sm text-neutral-500">
              {t.backup.freeSpaceBody(
                syncedLocal.assetIds.length,
                formatBytes(syncedLocal.totalBytes),
              )}
            </Text>
            <Button label={t.backup.freeSpace} variant="ghost" onPress={freeSpace} />
          </Card>
        ) : null}

        {failed.length ? (
          <Card className="gap-3">
            <View className="flex-row items-center gap-2">
              <RotateCcw size={16} color="#dc2626" />
              <Text className="text-base font-semibold text-neutral-900 dark:text-white">
                {t.backup.failedTitle} ({failed.length})
              </Text>
            </View>
            {failed.slice(0, 5).map((f) => (
              <View key={f.asset_id} className="flex-row items-center gap-2">
                <CloudOff size={14} color="#a3a3a3" />
                <Text
                  className="text-sm text-neutral-600 dark:text-neutral-300 flex-1"
                  numberOfLines={1}
                >
                  {f.filename ?? f.asset_id}
                </Text>
                <Text className="text-xs text-neutral-400 flex-1" numberOfLines={1}>
                  {f.last_error}
                </Text>
              </View>
            ))}
            <Button
              label={t.backup.retryAll}
              variant="ghost"
              onPress={async () => {
                await retryFailed();
                void runBackupPass().catch(() => {});
              }}
            />
          </Card>
        ) : null}

        <Button
          label={scanning ? t.backup.scanning : isWeb ? t.backup.pickFiles : t.backup.scanForNew}
          variant="ghost"
          loading={scanning}
          onPress={async () => {
            setScanning(true);
            setPickWarning(null);
            try {
              if (isWeb) {
                const result = await pickAndEnqueue();
                if (result.failed > 0) setPickWarning(t.backup.pickFailed(result.failed));
                else if (result.skipped > 0) setPickWarning(t.backup.pickSkipped(result.skipped));
              } else {
                await requestMediaPermissions();
              }
              // Botón manual: fuerza el escaneo aunque el intervalo no haya vencido.
              await runBackupPass({ forceScan: true });
            } catch (e) {
              setPickWarning(e instanceof Error ? e.message : String(e));
            } finally {
              setScanning(false);
            }
          }}
        />

        {pickWarning ? (
          <Text className="text-xs text-red-600 dark:text-red-400 text-center">{pickWarning}</Text>
        ) : null}

        {isWeb ? (
          <Card className="gap-3">
            <View className="flex-row items-center gap-2.5">
              <FolderInput size={18} color="#4f46e5" />
              <Text className="text-base font-semibold text-neutral-900 dark:text-white">
                {t.takeout.title}
              </Text>
            </View>
            <Text className="text-xs text-neutral-500 leading-relaxed">
              {t.settings.importTakeoutHint}
            </Text>
            <Button
              label={t.takeout.title}
              variant="ghost"
              onPress={() => router.push("/import-takeout")}
            />
          </Card>
        ) : null}

        {Platform.OS === "ios" ? (
          <Text className="text-xs text-neutral-400 text-center">{t.backup.noteIos}</Text>
        ) : Platform.OS === "android" ? (
          <Text className="text-xs text-neutral-400 text-center">{t.backup.noteAndroid}</Text>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}
