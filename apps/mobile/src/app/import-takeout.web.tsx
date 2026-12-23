import { estimateR2MonthlyCostUsd } from "@photos/shared";
import { useQuery } from "@tanstack/react-query";
import { router } from "expo-router";
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  CopyCheck,
  FileArchive,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Heart,
  Image as ImageIcon,
  MapPin,
  RotateCcw,
  Sparkles,
  UploadCloud,
} from "lucide-react-native";
import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { toast } from "sonner-native";
import { api } from "../api/client";
import { t } from "../i18n/es";
import { formatBytes, formatUsd } from "../lib/format";
import { Button, Card } from "../ui";
import { collectEntriesFromDataTransfer, collectEntriesFromFiles } from "../web/takeout/entries";
import {
  runTakeoutImport,
  type TakeoutImportReport,
  type TakeoutProgress,
} from "../web/takeout/importer";
import { parseTakeoutEntries, type TakeoutParseResult } from "../web/takeout/parser";

type Stage = "idle" | "scanning" | "ready" | "importing" | "done";

export default function ImportTakeoutWebScreen() {
  const storage = useQuery({ queryKey: ["storage"], queryFn: api.userStorage });
  const [stage, setStage] = useState<Stage>("idle");
  const [dragging, setDragging] = useState(false);
  const [scannedFiles, setScannedFiles] = useState(0);
  const [parseResult, setParseResult] = useState<TakeoutParseResult | null>(null);
  const [progress, setProgress] = useState<TakeoutProgress | null>(null);
  const [report, setReport] = useState<TakeoutImportReport | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const dropZoneRef = useRef<HTMLDivElement | null>(null);

  const processCollectedEntries = useCallback(
    async (collector: () => Promise<import("../web/takeout/entries").SourceEntry[]>) => {
      setStage("scanning");
      setErrorMsg(null);
      setScannedFiles(0);
      setReport(null);
      try {
        const entries = await collector();
        if (entries.length === 0) {
          setStage("idle");
          setErrorMsg(t.takeout.noMediaFound);
          return;
        }
        const parsed = await parseTakeoutEntries(entries, (done) => setScannedFiles(done));
        if (parsed.items.length === 0) {
          setStage("idle");
          setErrorMsg(t.takeout.noMediaFound);
          return;
        }
        setParseResult(parsed);
        setStage("ready");
      } catch (err) {
        setStage("idle");
        setErrorMsg(err instanceof Error ? err.message : "Error al analizar los archivos.");
      }
    },
    [],
  );

  // Eventos nativos de Drag & Drop HTML5 sobre la zona de soltar
  useEffect(() => {
    const el = dropZoneRef.current;
    if (!el || stage !== "idle") return;

    const onDragOver = (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setDragging(true);
    };
    const onDragLeave = (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setDragging(false);
    };
    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setDragging(false);
      if (!e.dataTransfer) return;
      const dt = e.dataTransfer;
      void processCollectedEntries(() =>
        collectEntriesFromDataTransfer(dt, (n) => setScannedFiles(n)),
      );
    };

    el.addEventListener("dragover", onDragOver);
    el.addEventListener("dragleave", onDragLeave);
    el.addEventListener("drop", onDrop);
    return () => {
      el.removeEventListener("dragover", onDragOver);
      el.removeEventListener("dragleave", onDragLeave);
      el.removeEventListener("drop", onDrop);
    };
  }, [stage, processCollectedEntries]);

  // Cancelar importación si el usuario sale de la pantalla
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const pickFolder = () => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.setAttribute("webkitdirectory", "");
    input.setAttribute("directory", "");
    input.addEventListener("change", () => {
      const files = input.files;
      input.remove();
      if (files && files.length > 0) {
        void processCollectedEntries(() =>
          collectEntriesFromFiles(files, (n) => setScannedFiles(n)),
        );
      }
    });
    input.addEventListener("cancel", () => input.remove());
    input.click();
  };

  const pickZips = () => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.accept = ".zip,application/zip";
    input.addEventListener("change", () => {
      const files = input.files;
      input.remove();
      if (files && files.length > 0) {
        void processCollectedEntries(() =>
          collectEntriesFromFiles(files, (n) => setScannedFiles(n)),
        );
      }
    });
    input.addEventListener("cancel", () => input.remove());
    input.click();
  };

  const startImport = async (itemsToRun = parseResult?.items) => {
    if (!itemsToRun || itemsToRun.length === 0) return;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setStage("importing");
    setErrorMsg(null);
    setProgress({
      phase: "hashing",
      current: 0,
      total: itemsToRun.length,
      currentFileName: "",
      imported: 0,
      duplicated: 0,
      failed: 0,
      albumsCreated: 0,
    });

    try {
      const result = await runTakeoutImport(itemsToRun, {
        signal: ctrl.signal,
        onProgress: (p) => setProgress(p),
      });
      setReport(result);
      setStage("done");
      if (!result.cancelled && result.imported > 0) {
        toast.success(`${result.imported} elementos importados desde Google Takeout`);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Error inesperado en la importación.");
      setStage("ready");
    } finally {
      if (abortRef.current === ctrl) abortRef.current = null;
    }
  };

  const cancelImport = () => {
    abortRef.current?.abort();
  };

  const resetImporter = () => {
    abortRef.current?.abort();
    setStage("idle");
    setParseResult(null);
    setProgress(null);
    setReport(null);
    setErrorMsg(null);
    setScannedFiles(0);
  };

  const totalBytes = parseResult?.items.reduce((sum, item) => sum + item.size, 0) ?? 0;

  const progressPct =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.current / progress.total) * 100))
      : 0;

  return (
    <SafeAreaView className="flex-1 bg-neutral-50 dark:bg-black" edges={["top"]}>
      <ScrollView contentContainerClassName="px-5 py-6 gap-5 max-w-3xl w-full self-center">
        {/* Cabecera */}
        <View className="flex-row items-center gap-3">
          <Pressable
            onPress={() => router.back()}
            accessibilityRole="button"
            className="p-2 -ml-2 rounded-full"
          >
            <ArrowLeft size={22} color="#6366f1" />
          </Pressable>
          <View className="flex-1">
            <Text className="text-2xl font-bold text-neutral-900 dark:text-white">
              {t.takeout.title}
            </Text>
            <Text className="text-xs text-neutral-500 mt-0.5">{t.takeout.subtitle}</Text>
          </View>
        </View>

        {errorMsg ? (
          <Card className="flex-row items-center gap-3 border border-red-200 dark:border-red-900/60 bg-red-50/40 dark:bg-red-950/20">
            <AlertCircle size={18} color="#dc2626" />
            <Text className="text-sm text-red-700 dark:text-red-300 flex-1">{errorMsg}</Text>
          </Card>
        ) : null}

        {/* Estado IDLE: Zona de Drag & Drop + botones de carpeta y ZIP */}
        {stage === "idle" ? (
          <View className="gap-4">
            <div
              ref={dropZoneRef}
              style={{
                borderWidth: 2,
                borderStyle: "dashed",
                borderColor: dragging ? "#4f46e5" : "#d4d4d4",
                borderRadius: 20,
                padding: 36,
                textAlign: "center",
                backgroundColor: dragging ? "rgba(79,70,229,0.06)" : "transparent",
                transition: "all 150ms ease",
              }}
            >
              <View className="items-center gap-3">
                <View className="w-14 h-14 rounded-2xl bg-indigo-500/10 items-center justify-center">
                  <UploadCloud size={28} color="#4f46e5" />
                </View>
                <Text className="text-lg font-semibold text-neutral-900 dark:text-white text-center">
                  {t.takeout.dropTitle}
                </Text>
                <Text className="text-sm text-neutral-500 text-center max-w-md">
                  {t.takeout.dropSubtitle}
                </Text>
              </View>
            </div>

            <View className="flex-row gap-3">
              <View className="flex-1">
                <Button label={t.takeout.pickFolder} onPress={pickFolder} />
              </View>
              <View className="flex-1">
                <Button label={t.takeout.pickZip} variant="ghost" onPress={pickZips} />
              </View>
            </View>

            <Card className="gap-2.5">
              <Text className="text-xs font-semibold text-neutral-400 uppercase">
                Qué se conserva al importar
              </Text>
              <View className="gap-2">
                <View className="flex-row items-center gap-2.5">
                  <Sparkles size={15} color="#6366f1" />
                  <Text className="text-sm text-neutral-600 dark:text-neutral-300 flex-1">
                    Fecha real de captura (photoTakenTime), descripciones y GPS de los .json
                    laterales
                  </Text>
                </View>
                <View className="flex-row items-center gap-2.5">
                  <Heart size={15} color="#e11d48" />
                  <Text className="text-sm text-neutral-600 dark:text-neutral-300 flex-1">
                    Favoritos y álbumes completos desde la estructura de carpetas y metadata.json
                  </Text>
                </View>
                <View className="flex-row items-center gap-2.5">
                  <CopyCheck size={15} color="#10b981" />
                  <Text className="text-sm text-neutral-600 dark:text-neutral-300 flex-1">
                    Deduplicación automática por SHA-256 contra lo que ya está en tu nube
                  </Text>
                </View>
                <View className="flex-row items-center gap-2.5">
                  <FileArchive size={15} color="#f59e0b" />
                  <Text className="text-sm text-neutral-600 dark:text-neutral-300 flex-1">
                    HEIC/HEVC, Live Photos, Motion Photos y videos grandes vía subida multipart
                  </Text>
                </View>
              </View>
            </Card>
          </View>
        ) : null}

        {/* Estado SCANNING */}
        {stage === "scanning" ? (
          <Card className="items-center py-10 gap-3">
            <FolderOpen size={32} color="#4f46e5" />
            <Text className="text-base font-semibold text-neutral-900 dark:text-white">
              {t.takeout.scanning}
            </Text>
            {scannedFiles > 0 ? (
              <Text className="text-sm text-neutral-500">
                {t.takeout.scannedCount(scannedFiles)}
              </Text>
            ) : null}
          </Card>
        ) : null}

        {/* Estado READY: Resumen previo antes de iniciar la subida */}
        {stage === "ready" && parseResult ? (
          <Card className="gap-4">
            <View className="flex-row items-center gap-2.5">
              <FolderInput size={20} color="#4f46e5" />
              <Text className="text-lg font-semibold text-neutral-900 dark:text-white">
                {t.takeout.readyTitle}
              </Text>
            </View>
            <Text className="text-sm text-neutral-600 dark:text-neutral-300">
              {t.takeout.readySummary(
                parseResult.items.length,
                parseResult.matchedSidecars,
                parseResult.albums.length,
              )}
            </Text>

            <View className="flex-row flex-wrap gap-2">
              <View className="px-3 py-1.5 rounded-full bg-neutral-100 dark:bg-neutral-800">
                <Text className="text-xs font-medium text-neutral-700 dark:text-neutral-300">
                  Tamaño total: {formatBytes(totalBytes)}
                </Text>
              </View>
              {parseResult.heicCount > 0 ? (
                <View className="px-3 py-1.5 rounded-full bg-indigo-500/10">
                  <Text className="text-xs font-medium text-indigo-600 dark:text-indigo-400">
                    {parseResult.heicCount} HEIC/HEIF
                  </Text>
                </View>
              ) : null}
              {parseResult.liveOrMotionCount > 0 ? (
                <View className="px-3 py-1.5 rounded-full bg-amber-500/10">
                  <Text className="text-xs font-medium text-amber-700 dark:text-amber-400">
                    {parseResult.liveOrMotionCount} Live / Motion Photos
                  </Text>
                </View>
              ) : null}
              {parseResult.skippedTrashed > 0 ? (
                <View className="px-3 py-1.5 rounded-full bg-neutral-100 dark:bg-neutral-800">
                  <Text className="text-xs text-neutral-500">
                    {parseResult.skippedTrashed} en papelera omitidos
                  </Text>
                </View>
              ) : null}
              {parseResult.skippedUnsupported > 0 ? (
                <View className="px-3 py-1.5 rounded-full bg-neutral-100 dark:bg-neutral-800">
                  <Text className="text-xs text-neutral-500">
                    {parseResult.skippedUnsupported} formatos no admitidos omitidos
                  </Text>
                </View>
              ) : null}
            </View>

            {storage.data
              ? (() => {
                  const projectedTotal = storage.data.usedBytes + totalBytes;
                  const exceedsQuota = projectedTotal > storage.data.maxBytes;
                  const projectedCost = estimateR2MonthlyCostUsd(projectedTotal);
                  return (
                    <View
                      className={`rounded-xl p-3 border gap-1.5 ${
                        exceedsQuota
                          ? "border-amber-300 dark:border-amber-900 bg-amber-50/70 dark:bg-amber-950/30"
                          : "border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900/50"
                      }`}
                    >
                      <View className="flex-row items-center justify-between gap-2">
                        <View className="flex-row items-center gap-1.5 flex-1">
                          {exceedsQuota ? <AlertTriangle size={15} color="#d97706" /> : null}
                          <Text
                            className={`text-xs font-semibold ${
                              exceedsQuota
                                ? "text-amber-700 dark:text-amber-400"
                                : "text-neutral-700 dark:text-neutral-200"
                            }`}
                          >
                            {exceedsQuota
                              ? "Este paquete supera tu cuota actual"
                              : "Capacidad y coste estimado tras importar"}
                          </Text>
                        </View>
                        <Pressable onPress={() => router.push("/storage")}>
                          <Text className="text-xs font-semibold text-indigo-600 dark:text-indigo-400">
                            Ver panel
                          </Text>
                        </Pressable>
                      </View>
                      <Text className="text-xs text-neutral-600 dark:text-neutral-300 leading-relaxed">
                        {exceedsQuota
                          ? `Uso actual (${formatBytes(storage.data.usedBytes)}) + Takeout (${formatBytes(totalBytes)}) = ${formatBytes(projectedTotal)}, frente a tu cuota de ${formatBytes(storage.data.maxBytes)}. La importación se detendrá al llenar la cuota (salvo duplicados). Amplía tu cuota antes de continuar.`
                          : `Total estimado: ${formatBytes(projectedTotal)} de ${formatBytes(storage.data.maxBytes)} · Coste R2 aprox.: ~${formatUsd(projectedCost)}/mes (10 GB gratis, sin egress).`}
                      </Text>
                    </View>
                  );
                })()
              : null}

            {parseResult.albums.length > 0 ? (
              <View className="gap-1.5 pt-1 border-t border-neutral-100 dark:border-neutral-800">
                <Text className="text-xs font-semibold text-neutral-400 uppercase">
                  Álbumes detectados ({parseResult.albums.length})
                </Text>
                <Text className="text-xs text-neutral-500" numberOfLines={3}>
                  {parseResult.albums.join(" · ")}
                </Text>
              </View>
            ) : null}

            <View className="flex-row gap-3 pt-2">
              <View className="flex-1">
                <Button label={t.takeout.startImport} onPress={() => void startImport()} />
              </View>
              <Button label={t.takeout.clearSelection} variant="ghost" onPress={resetImporter} />
            </View>
          </Card>
        ) : null}

        {/* Estado IMPORTING: Progreso en vivo */}
        {stage === "importing" && progress ? (
          <Card className="gap-4">
            <View className="flex-row items-center justify-between">
              <Text className="text-base font-semibold text-neutral-900 dark:text-white">
                {t.takeout.phase(progress.phase)}
              </Text>
              <Text className="text-sm font-semibold text-indigo-600 dark:text-indigo-400">
                {progressPct}%
              </Text>
            </View>

            <View className="h-2.5 rounded-full bg-neutral-200 dark:bg-neutral-800 overflow-hidden">
              <View
                className="h-full bg-accent rounded-full"
                style={{ width: `${progressPct}%` }}
              />
            </View>

            <Text className="text-xs text-neutral-500" numberOfLines={1}>
              {progress.current} de {progress.total}
              {progress.currentFileName ? ` · ${progress.currentFileName}` : ""}
            </Text>

            <View className="flex-row gap-2">
              <View className="flex-1 p-3 rounded-xl bg-emerald-500/10 items-center">
                <Text className="text-lg font-bold text-emerald-700 dark:text-emerald-400">
                  {progress.imported}
                </Text>
                <Text className="text-[11px] text-neutral-500">{t.takeout.imported}</Text>
              </View>
              <View className="flex-1 p-3 rounded-xl bg-indigo-500/10 items-center">
                <Text className="text-lg font-bold text-indigo-700 dark:text-indigo-400">
                  {progress.duplicated}
                </Text>
                <Text className="text-[11px] text-neutral-500">{t.takeout.duplicated}</Text>
              </View>
              <View className="flex-1 p-3 rounded-xl bg-red-500/10 items-center">
                <Text className="text-lg font-bold text-red-700 dark:text-red-400">
                  {progress.failed}
                </Text>
                <Text className="text-[11px] text-neutral-500">{t.takeout.failed}</Text>
              </View>
              <View className="flex-1 p-3 rounded-xl bg-amber-500/10 items-center">
                <Text className="text-lg font-bold text-amber-700 dark:text-amber-400">
                  {progress.albumsCreated}
                </Text>
                <Text className="text-[11px] text-neutral-500">{t.takeout.albumsCreated}</Text>
              </View>
            </View>

            <Button label={t.takeout.cancelImport} variant="ghost" onPress={cancelImport} />
          </Card>
        ) : null}

        {/* Estado DONE: Informe completo */}
        {stage === "done" && report ? (
          <View className="gap-4">
            <Card className="gap-4">
              <View className="flex-row items-center gap-2.5">
                {report.cancelled ? (
                  <AlertCircle size={22} color="#d97706" />
                ) : (
                  <CheckCircle2 size={22} color="#10b981" />
                )}
                <Text className="text-lg font-bold text-neutral-900 dark:text-white">
                  {report.cancelled ? t.takeout.reportCancelledTitle : t.takeout.reportTitle}
                </Text>
              </View>

              {/* 4 métricas principales del informe */}
              <View className="flex-row gap-2.5">
                <View className="flex-1 p-3.5 rounded-xl bg-emerald-500/10 items-center gap-0.5">
                  <Text className="text-2xl font-bold text-emerald-700 dark:text-emerald-400">
                    {report.imported}
                  </Text>
                  <Text className="text-xs text-neutral-600 dark:text-neutral-400">
                    {t.takeout.imported}
                  </Text>
                </View>
                <View className="flex-1 p-3.5 rounded-xl bg-indigo-500/10 items-center gap-0.5">
                  <Text className="text-2xl font-bold text-indigo-700 dark:text-indigo-400">
                    {report.duplicated}
                  </Text>
                  <Text className="text-xs text-neutral-600 dark:text-neutral-400">
                    {t.takeout.duplicated}
                  </Text>
                </View>
                <View className="flex-1 p-3.5 rounded-xl bg-red-500/10 items-center gap-0.5">
                  <Text className="text-2xl font-bold text-red-700 dark:text-red-400">
                    {report.failed.length}
                  </Text>
                  <Text className="text-xs text-neutral-600 dark:text-neutral-400">
                    {t.takeout.failed}
                  </Text>
                </View>
                <View className="flex-1 p-3.5 rounded-xl bg-amber-500/10 items-center gap-0.5">
                  <Text className="text-2xl font-bold text-amber-700 dark:text-amber-400">
                    {report.albumsCreated.length}
                  </Text>
                  <Text className="text-xs text-neutral-600 dark:text-neutral-400 text-center">
                    {t.takeout.albumsCreated}
                  </Text>
                </View>
              </View>

              {/* Resumen de metadatos preservados */}
              {report.imported > 0 ? (
                <View className="flex-row flex-wrap gap-2 pt-2 border-t border-neutral-100 dark:border-neutral-800">
                  {report.metadataStats.withTakenTime > 0 ? (
                    <View className="flex-row items-center gap-1.5 px-2.5 py-1 rounded-full bg-neutral-100 dark:bg-neutral-800">
                      <ImageIcon size={12} color="#6366f1" />
                      <Text className="text-xs text-neutral-600 dark:text-neutral-300">
                        {report.metadataStats.withTakenTime} fechas reales
                      </Text>
                    </View>
                  ) : null}
                  {report.metadataStats.withCaption > 0 ? (
                    <View className="flex-row items-center gap-1.5 px-2.5 py-1 rounded-full bg-neutral-100 dark:bg-neutral-800">
                      <Sparkles size={12} color="#6366f1" />
                      <Text className="text-xs text-neutral-600 dark:text-neutral-300">
                        {report.metadataStats.withCaption} descripciones
                      </Text>
                    </View>
                  ) : null}
                  {report.metadataStats.favorites > 0 ? (
                    <View className="flex-row items-center gap-1.5 px-2.5 py-1 rounded-full bg-neutral-100 dark:bg-neutral-800">
                      <Heart size={12} color="#e11d48" />
                      <Text className="text-xs text-neutral-600 dark:text-neutral-300">
                        {report.metadataStats.favorites} favoritos
                      </Text>
                    </View>
                  ) : null}
                  {report.metadataStats.withGps > 0 ? (
                    <View className="flex-row items-center gap-1.5 px-2.5 py-1 rounded-full bg-neutral-100 dark:bg-neutral-800">
                      <MapPin size={12} color="#10b981" />
                      <Text className="text-xs text-neutral-600 dark:text-neutral-300">
                        {report.metadataStats.withGps} con GPS
                      </Text>
                    </View>
                  ) : null}
                </View>
              ) : null}

              <View className="flex-row gap-3 pt-1">
                <View className="flex-1">
                  <Button label={t.takeout.goToGallery} onPress={() => router.replace("/(tabs)")} />
                </View>
                <Button label={t.takeout.importMore} variant="ghost" onPress={resetImporter} />
              </View>
            </Card>

            {/* Álbumes creados y actualizados */}
            {report.albumsCreated.length > 0 || report.albumsUpdated.length > 0 ? (
              <Card className="gap-3">
                <View className="flex-row items-center gap-2">
                  <FolderPlus size={16} color="#4f46e5" />
                  <Text className="text-base font-semibold text-neutral-900 dark:text-white">
                    {t.takeout.albumsCreated} ({report.albumsCreated.length})
                    {report.albumsUpdated.length > 0
                      ? ` · ${t.takeout.albumsUpdated} (${report.albumsUpdated.length})`
                      : ""}
                  </Text>
                </View>
                {[...report.albumsCreated, ...report.albumsUpdated].map((a) => (
                  <Pressable
                    key={a.id}
                    onPress={() => router.push(`/albums/${a.id}`)}
                    accessibilityRole="button"
                    className="flex-row items-center justify-between py-2 border-t border-neutral-100 dark:border-neutral-800"
                  >
                    <View className="flex-1 mr-2">
                      <Text
                        className="text-sm font-medium text-neutral-900 dark:text-white"
                        numberOfLines={1}
                      >
                        {a.title}
                      </Text>
                      <Text className="text-xs text-neutral-500">
                        {a.mediaCount} {a.mediaCount === 1 ? "elemento" : "elementos"} ·{" "}
                        {a.created ? "Nuevo" : "Actualizado"}
                      </Text>
                    </View>
                    <Text className="text-xs font-semibold text-indigo-600 dark:text-indigo-400">
                      Abrir
                    </Text>
                  </Pressable>
                ))}
              </Card>
            ) : null}

            {/* Lista de archivos fallidos + botón de reintentar */}
            {report.failed.length > 0 ? (
              <Card className="gap-3">
                <View className="flex-row items-center gap-2">
                  <RotateCcw size={16} color="#dc2626" />
                  <Text className="text-base font-semibold text-neutral-900 dark:text-white">
                    {t.takeout.failedListTitle} ({report.failed.length})
                  </Text>
                </View>
                {report.failed.slice(0, 25).map((f) => (
                  <View
                    key={f.item.path}
                    className="py-1.5 border-t border-neutral-100 dark:border-neutral-800 gap-0.5"
                  >
                    <Text
                      className="text-sm font-medium text-neutral-800 dark:text-neutral-200"
                      numberOfLines={1}
                    >
                      {f.item.name}
                    </Text>
                    <Text className="text-xs text-red-600 dark:text-red-400" numberOfLines={2}>
                      {f.reason}
                    </Text>
                  </View>
                ))}
                {report.failed.length > 25 ? (
                  <Text className="text-xs text-neutral-400">
                    Mostrando los primeros 25 de {report.failed.length} errores.
                  </Text>
                ) : null}
                <Button
                  label={t.takeout.retryFailed}
                  variant="ghost"
                  onPress={() => void startImport(report.failed.map((f) => f.item))}
                />
              </Card>
            ) : null}
          </View>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}
