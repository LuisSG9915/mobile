import { FlashList, type FlashListRef } from "@shopify/flash-list";
import { useQuery } from "@tanstack/react-query";
import { Image, type ImageSource } from "expo-image";
import { router } from "expo-router";
import {
  AlertCircle,
  Calendar,
  Check,
  Download,
  Folder,
  FolderPlus,
  Heart,
  LockKeyhole,
  MapPin,
  Pause,
  Play,
  Search,
  Trash2,
  Upload,
  Wifi,
  X,
} from "lucide-react-native";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  BackHandler,
  FlatList,
  type GestureResponderEvent,
  Linking,
  Modal,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  PixelRatio,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { SafeAreaView } from "react-native-safe-area-context";
import { toast } from "sonner-native";
import { api } from "../../api/client";
import { t } from "../../i18n/es";
import { downloadMany } from "../../lib/download-many";
import { useQueueEvents, useThrottledQueueTick } from "../../lib/events";
import { formatDuration, monthLabelUtc } from "../../lib/format";
import { deleteLocalAssets } from "../../lib/free-space";
import type { GalleryRow, HybridPhoto } from "../../lib/gallery";
import {
  buildGridGeometry,
  GRID_GAP,
  HEADER_HEIGHT,
  hitTestPhoto,
  photoOffset,
} from "../../lib/grid-geometry";
import { hapticMedium, hapticSelection } from "../../lib/haptics";
import { canDecodeWithoutAlpha } from "../../lib/image-alpha";
import { monthJumpView } from "../../lib/month-jump";
import { deletePrivateLocalCopies, setPrivate } from "../../lib/private-media";
import { invalidateMediaLifecycleQueries, queryClient } from "../../lib/query-client";
import { useSettings, useSyncProgress } from "../../lib/store";
import { thumbhashPlaceholder } from "../../lib/thumbhash-placeholder";
import { useHybridGallery } from "../../lib/use-hybrid-gallery";
import { useMediaAccess } from "../../lib/use-media-access";
import { toUserMessage } from "../../lib/user-message";
import { useSystemVideoThumbnail } from "../../lib/video-thumbnail";
import { setViewerOrigin } from "../../lib/viewer-origin";
import { hasQuotaFailure, isBackupPaused, retryFailed, setBackupPaused } from "../../queue/db";
import { allowUploadOnCellularOnce, isRunning } from "../../queue/processor";
import { runBackupPass } from "../../queue/runner";
import { mapWithConcurrency } from "../../queue/shared";
import { EmptyState, SelectAlbumsModal, SyncBadge } from "../../ui";
import { AddToAlbumModal } from "../../ui/AddToAlbumModal";
import { FastScrubber, ymToEndOfMonthIso } from "../../ui/FastScrubber";
import { MemoriesBar } from "../../ui/MemoriesBar";
import { SyncStatusAvatar } from "../../ui/SyncStatusAvatar";

const isWeb = Platform.OS === "web";

// Densidades del pinch-to-zoom: detalle (1), normal (3), compacta (5).
const DENSITY_LEVELS = [1, 3, 5];

const FILTER_KEYS = [
  ["all", t.gallery.filterAll],
  ["photos", t.gallery.filterPhotos],
  ["videos", t.gallery.filterVideos],
  ["favorites", t.gallery.filterFavorites],
  ["screenshots", t.gallery.filterScreenshots],
  ["documents", t.gallery.filterDocuments],
] as const;

function pinchLevel(columns: number, dir: -1 | 1): number {
  let i = 0;
  for (let j = 1; j < DENSITY_LEVELS.length; j++) {
    if (Math.abs(DENSITY_LEVELS[j] - columns) < Math.abs(DENSITY_LEVELS[i] - columns)) i = j;
  }
  return DENSITY_LEVELS[Math.min(DENSITY_LEVELS.length - 1, Math.max(0, i + dir))];
}

type CellProps = {
  photo: HybridPhoto;
  size: number;
  selecting: boolean;
  selected: boolean;
  /** Primeras celdas visibles: expo-image las descarga antes. */
  highPriority?: boolean;
  onPress: (photo: HybridPhoto) => void;
  onLongPress: (photo: HybridPhoto) => void;
};

/**
 * Celda memoizada: los ticks de la cola regeneran los HybridPhoto, así que se
 * comparan solo los campos visibles — un badge que cambia re-renderiza su
 * celda sin tocar el resto de la cuadrícula.
 */
const PhotoCell = memo(
  function PhotoCell({
    photo,
    size,
    selecting,
    selected,
    highPriority,
    onPress,
    onLongPress,
  }: CellProps) {
    const uri = photo.localUri ?? photo.thumbUrl;
    // Para vídeos locales sin miniatura remota, el SO ofrece una thumbnail rápida
    // (ContentResolver.loadThumbnail en Android) en vez de decodificar el mp4.
    const systemThumb = useSystemVideoThumbnail(
      photo.mediaType === "video" && !photo.thumbUrl ? photo.localUri : null,
    );
    const displayUri = systemThumb ?? uri;
    // Las URLs prefirmadas cambian en cada fetch; sin clave estable
    // expo-image no reutiliza el disco y la celda queda en negro.
    const cacheKey = photo.remoteId ? `thumb-${photo.remoteId}` : photo.key;
    // Videos respaldados: la miniatura remota (WebP ~20 KB) carga al instante;
    // decodificar el mp4 local con MediaMetadataRetriever tarda 4-5 s por celda
    // en primera vista. La URI local queda como fallback si la prefirmada
    // expiró o no hay red.
    // Acotar el bitmap decodificado al tamaño real de la celda: sin esto el
    // frame de un video llega full-res (1080p ≈ 8 MB) aunque la celda mida 120 dp.
    const px = Math.round((size - GRID_GAP) * PixelRatio.get());
    // Vídeos respaldados: preferimos la miniatura remota (WebP ~20 KB) y, solo
    // si falla, caemos a la URI local. Así evitamos decodificar el mp4 en paralelo.
    const [remoteThumbFailed, setRemoteThumbFailed] = useState(false);
    useEffect(() => {
      setRemoteThumbFailed(false);
    }, [photo.key]);
    const source: ImageSource[] = useMemo(() => {
      if (photo.mediaType === "video" && photo.thumbUrl && photo.localUri && !remoteThumbFailed) {
        return [{ uri: photo.thumbUrl, cacheKey, width: px, height: px }];
      }
      if (photo.mediaType === "video" && photo.thumbUrl && photo.localUri && remoteThumbFailed) {
        return [{ uri: photo.localUri, cacheKey: `${cacheKey}-local`, width: px, height: px }];
      }
      return [{ uri: displayUri ?? undefined, cacheKey, width: px, height: px }];
    }, [
      photo.mediaType,
      photo.thumbUrl,
      photo.localUri,
      displayUri,
      cacheKey,
      px,
      remoteThumbFailed,
    ]);
    return (
      <Pressable
        accessibilityRole="imagebutton"
        accessibilityLabel={`${photo.mediaType === "video" ? "Video" : "Foto"}${selected ? ", seleccionada" : ""}`}
        accessibilityState={{ selected }}
        onPress={() => onPress(photo)}
        onLongPress={() => onLongPress(photo)}
        delayLongPress={350}
        style={{
          width: size - GRID_GAP,
          height: size - GRID_GAP,
          marginRight: GRID_GAP,
          marginBottom: GRID_GAP,
        }}
        className="bg-neutral-200 dark:bg-neutral-800"
      >
        {displayUri ? (
          <Image
            source={source}
            onError={() => {
              if (photo.mediaType === "video" && photo.thumbUrl && photo.localUri) {
                setRemoteThumbFailed(true);
              }
            }}
            placeholder={thumbhashPlaceholder(photo.thumbhash)}
            contentFit="cover"
            transition={200}
            recyclingKey={photo.key}
            priority={highPriority ? "high" : "normal"}
            // RGB_565: la mitad de memoria por bitmap en la cuadrícula, pero sin alfa:
            // solo para JPEG y miniaturas remotas (PNG/WebP/GIF salían negros).
            decodeFormat={canDecodeWithoutAlpha(displayUri) ? "rgb" : "argb"}
            // Fotos: memory-disk (reciclado instantáneo, evita celdas revueltas).
            // Vídeos: disk (los frames decodificados pesan MB y se reciclan menos).
            cachePolicy={photo.mediaType === "video" ? "disk" : "memory-disk"}
            style={{
              width: "100%",
              height: "100%",
              // Fondo claro bajo imágenes con transparencia (capturas/PNG).
              backgroundColor: canDecodeWithoutAlpha(displayUri) ? undefined : "#d4d4d4",
            }}
          />
        ) : null}
        {selected ? <View className="absolute inset-0 bg-accent/40" /> : null}
        {photo.mediaType === "video" ? (
          <View className="absolute bottom-1 right-1 flex-row items-center bg-black/60 rounded-md px-1.5 py-0.5 gap-1">
            <Play size={10} color="#fff" />
            <Text className="text-white text-[10px] font-medium">
              {formatDuration(photo.durationMs) ?? ""}
            </Text>
          </View>
        ) : null}
        {selecting ? (
          <View
            className={`absolute top-1 right-1 w-5 h-5 rounded-full border-2 items-center justify-center ${
              selected ? "bg-accent border-accent" : "border-white/80 bg-black/20"
            }`}
          >
            {selected ? <Check size={12} color="#fff" /> : null}
          </View>
        ) : null}
        {photo.remote?.isFavorite ? (
          <View className="absolute bottom-1.5 left-1.5 bg-black/50 rounded-full p-1 shadow-sm">
            <Heart size={12} color="#f43f5e" fill="#f43f5e" />
          </View>
        ) : null}
        {/* Ya respaldado / solo en la nube: sin badge. En una cuadrícula
            grande es ruido visual y mantenía una suscripción al store de
            progreso por celda. */}
        {photo.syncStatus === "SYNCED" || photo.syncStatus === "REMOTE_ONLY" ? null : (
          <SyncBadge status={photo.syncStatus} progress={photo.progress} assetId={photo.assetId} />
        )}
      </Pressable>
    );
  },
  (prev, next) =>
    prev.size === next.size &&
    prev.selecting === next.selecting &&
    prev.selected === next.selected &&
    prev.highPriority === next.highPriority &&
    prev.photo.key === next.photo.key &&
    prev.photo.syncStatus === next.photo.syncStatus &&
    prev.photo.localUri === next.photo.localUri &&
    // Comparar la URL completa re-renderiza toda la cuadrícula cuando rueda la
    // ventana de prefirma (cada 6 h) aunque la imagen ya esté cacheada. Basta
    // con saber si hay miniatura remota o no: el `cacheKey` estable por
    // remoteId mantiene el bitmap y `remoteId` cubre el cambio de foto.
    !prev.photo.thumbUrl === !next.photo.thumbUrl &&
    prev.photo.remoteId === next.photo.remoteId &&
    prev.photo.remote?.isFavorite === next.photo.remote?.isFavorite,
);

/**
 * Píldora de estado aislada: solo se re-renderiza si cambian `status` o
 * `filesRemaining` (o un evento estructural), nunca por los ticks de bytes.
 */
const SmartSyncBanner = memo(function SmartSyncBanner() {
  const status = useSyncProgress((s) => s.status);
  const filesRemaining = useSyncProgress((s) => s.filesRemaining);
  const wifiOnly = useSettings((s) => s.wifiOnly);
  useThrottledQueueTick(400);
  const paused = isBackupPaused();
  const [dismissed, setDismissed] = useState(false);

  const access = useMediaAccess();

  const banner = useMemo(() => {
    if (access === "limited" || access === "none") {
      return {
        kind: "access" as const,
        text: access === "none" ? t.gallery.bannerAccessNone : t.gallery.bannerAccessLimited,
        action: t.gallery.bannerAccessAction,
        onPress: () => {
          void Linking.openSettings();
        },
      };
    }
    if (status === "error" && hasQuotaFailure()) {
      // Reintentar solo volvería a topar con la cuota: llevar a liberar espacio.
      return {
        kind: "error" as const,
        text: t.gallery.bannerQuota,
        action: t.gallery.bannerQuotaAction,
        onPress: () => router.push("/trash"),
      };
    }
    if (status === "error") {
      return {
        kind: "error" as const,
        text: t.gallery.bannerError,
        action: t.gallery.bannerRetry,
        onPress: () => {
          void retryFailed()
            .then(() => {
              useQueueEvents.getState().emit();
              void runBackupPass().catch(() => {});
            })
            .catch(() => {});
        },
      };
    }
    if (paused && filesRemaining > 0) {
      return {
        kind: "paused" as const,
        text: t.gallery.bannerPaused(filesRemaining),
        action: t.gallery.bannerResume,
        onPress: () => {
          setBackupPaused(false);
          useQueueEvents.getState().emit();
          void runBackupPass().catch(() => {});
        },
      };
    }
    if (!isRunning() && filesRemaining > 0 && wifiOnly) {
      return {
        kind: "wifi" as const,
        text: t.gallery.bannerWifi(filesRemaining),
        action: t.gallery.bannerUploadNow,
        onPress: () => {
          allowUploadOnCellularOnce();
          void runBackupPass().catch(() => {});
        },
      };
    }
    return null;
  }, [access, status, filesRemaining, paused, wifiOnly]);

  useEffect(() => {
    setDismissed(false);
  }, [banner?.kind]);

  if (!banner || dismissed) return null;
  return (
    <View className="mx-4 mb-2 flex-row items-center gap-2 rounded-xl border border-amber-300/60 bg-amber-50 px-3 py-2 dark:border-amber-700/60 dark:bg-amber-950/40">
      {banner.kind === "error" || banner.kind === "access" ? (
        <AlertCircle size={15} color="#dc2626" />
      ) : banner.kind === "paused" ? (
        <Pause size={15} color="#d97706" />
      ) : (
        <Wifi size={15} color="#d97706" />
      )}
      <Text className="flex-1 text-xs font-medium text-amber-900 dark:text-amber-100">
        {banner.text}
      </Text>
      <Pressable onPress={banner.onPress} hitSlop={8} accessibilityRole="button">
        <Text className="text-xs font-semibold text-accent">{banner.action}</Text>
      </Pressable>
      <Pressable
        onPress={() => setDismissed(true)}
        hitSlop={8}
        accessibilityLabel={t.gallery.bannerDismiss}
      >
        <X size={14} color="#a3a3a3" />
      </Pressable>
    </View>
  );
});

export default function GalleryScreen() {
  const { width } = useWindowDimensions();
  const columns = useSettings((s) => s.gridColumns);
  const setGridColumns = useSettings((s) => s.setGridColumns);
  const timelineFilter = useSettings((s) => s.timelineFilter);
  const setTimelineFilter = useSettings((s) => s.setTimelineFilter);
  const albumFilter = useSettings((s) => s.albumFilter);
  const setAlbumFilter = useSettings((s) => s.setAlbumFilter);
  const syncedAlbumIds = useSettings((s) => s.syncedAlbumIds);
  const setSyncedAlbumIds = useSettings((s) => s.setSyncedAlbumIds);
  const cell = width / columns;
  const [albumModalOpen, setAlbumModalOpen] = useState(false);
  // La cola (initializeQueue en web) y el runner viven en (tabs)/_layout.tsx
  // via useQueueSession + useBackupRunner.
  const [timelineBefore, setTimelineBefore] = useState<string | undefined>(undefined);
  const { photos, rows, query, refreshLocal, loadMore } = useHybridGallery(
    timelineFilter,
    albumFilter,
    timelineBefore,
  );

  const listRef = useRef<FlashListRef<GalleryRow>>(null);
  const gridRef = useRef<View>(null);
  const gridPage = useRef({ x: 0, y: 0 });
  const scrollY = useRef(0);
  const lastHitRow = useRef(-1);
  const [selected, setSelected] = useState<Set<string> | null>(null);
  // Ref espejo para que las celdas memoizadas lean el modo actual sin stale
  // closures (los callbacks estables no pueden capturar `selected` directo).
  const selectedRef = useRef<Set<string> | null>(null);
  selectedRef.current = selected;
  const lastScrollY = useRef(0);
  const filtersVisible = useSharedValue(1);
  const filtersStyle = useAnimatedStyle(() => ({
    height: filtersVisible.value * 44,
    opacity: filtersVisible.value,
    overflow: "hidden",
  }));

  const handleScroll = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      const y = e.nativeEvent.contentOffset.y;
      scrollY.current = y;
      if (selectedRef.current) {
        filtersVisible.value = withTiming(1, { duration: 180 });
        lastScrollY.current = y;
        return;
      }
      if (y > lastScrollY.current + 10 && y > 60) {
        filtersVisible.value = withTiming(0, { duration: 180 });
      } else if (y < lastScrollY.current - 8 || y <= 20) {
        filtersVisible.value = withTiming(1, { duration: 180 });
      }
      lastScrollY.current = y;
    },
    [filtersVisible],
  );

  useEffect(() => {
    if (!selected) filtersVisible.value = withTiming(1, { duration: 180 });
  }, [selected, filtersVisible]);

  useEffect(() => {
    if (!selected) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      setSelected(null);
      return true;
    });
    return () => sub.remove();
  }, [selected]);

  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const dragDepthRef = useRef(0);

  useEffect(() => {
    if (Platform.OS !== "web") return;

    const handleDragEnter = (e: DragEvent) => {
      if (e.dataTransfer?.types?.includes("Files")) {
        dragDepthRef.current += 1;
        setIsDraggingOver(true);
      }
    };

    const handleDragOver = (e: DragEvent) => {
      if (e.dataTransfer?.types?.includes("Files")) {
        e.preventDefault();
      }
    };

    const handleDragLeave = (_e: DragEvent) => {
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) {
        setIsDraggingOver(false);
      }
    };

    const handleDrop = async (e: DragEvent) => {
      e.preventDefault();
      dragDepthRef.current = 0;
      setIsDraggingOver(false);

      const files = e.dataTransfer?.files;
      if (!files || files.length === 0) return;

      try {
        const { enqueueFiles } = await import("../../web/files");
        const res = await enqueueFiles(files);
        if (res.added > 0) {
          toast.success(
            res.added === 1
              ? "1 archivo añadido a la cola de respaldo"
              : `${res.added} archivos añadidos a la cola de respaldo`,
          );
          void runBackupPass({ forceScan: true }).catch(() => {});
        }
        if (res.skipped > 0) {
          toast.error(t.backup.pickSkipped(res.skipped));
        } else if (res.added === 0 && res.failed > 0) {
          toast.error(t.backup.pickFailed(res.failed));
        }
      } catch {
        toast.error("Error al procesar los archivos arrastrados.");
      }
    };

    window.addEventListener("dragenter", handleDragEnter);
    window.addEventListener("dragover", handleDragOver);
    window.addEventListener("dragleave", handleDragLeave);
    window.addEventListener("drop", handleDrop);

    return () => {
      window.removeEventListener("dragenter", handleDragEnter);
      window.removeEventListener("dragover", handleDragOver);
      window.removeEventListener("dragleave", handleDragLeave);
      window.removeEventListener("drop", handleDrop);
    };
  }, []);

  const [dragSelecting, setDragSelecting] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  const [addToAlbumOpen, setAddToAlbumOpen] = useState(false);
  // Salto temporal directo (?before=): mes elegido en el modal o scrubber.
  const [jumpOpen, setJumpOpen] = useState(false);
  const [jumpYm, setJumpYm] = useState<string | null>(null);
  const months = useQuery({
    queryKey: ["timeline-months"],
    queryFn: api.timelineMonths,
    enabled: true,
    staleTime: 60_000,
  });

  // Índice por mes del primer elemento (y su header) para saltar en O(1)
  // en vez de recorrer `rows` linealmente en cada salto.
  const monthIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    let lastHeader = -1;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (r.type === "header") {
        lastHeader = i;
        continue;
      }
      if (r.type === "photo") {
        const ym = new Date(r.photo.takenAt).toISOString().slice(0, 7);
        if (!map.has(ym)) {
          map.set(ym, lastHeader >= 0 ? lastHeader : i);
        }
      }
    }
    return map;
  }, [rows]);

  const jumpToMonth = useCallback(
    (ym: string) => {
      const target = monthIndexMap.get(ym);
      if (target !== undefined) {
        listRef.current?.scrollToIndex({ index: target, animated: true });
        setJumpYm(null);
      } else {
        setJumpYm(ym);
        setTimelineBefore(ymToEndOfMonthIso(ym));
      }
    },
    [monthIndexMap],
  );

  // Prefetch del mes adyacente (más antiguo) al saltar de mes, para que el
  // scroll posterior no espere a la red.
  useEffect(() => {
    if (!jumpYm) return;
    const parts = jumpYm.split("-").map(Number);
    if (parts.length !== 2 || !parts[0] || !parts[1]) return;
    const prevDate = new Date(parts[0], parts[1] - 2, 1);
    const prevYm = `${prevDate.getFullYear()}-${String(prevDate.getMonth() + 1).padStart(2, "0")}`;
    const beforePrev = ymToEndOfMonthIso(prevYm);
    void queryClient
      .prefetchInfiniteQuery({
        queryKey: ["timeline", timelineFilter, beforePrev],
        queryFn: ({ pageParam }) => api.timeline(pageParam, 60, timelineFilter, beforePrev),
        initialPageParam: undefined,
      })
      .catch(() => {});
  }, [jumpYm, timelineFilter]);

  useEffect(() => {
    if (!jumpYm) return;
    const target = monthIndexMap.get(jumpYm);
    if (target !== undefined) {
      listRef.current?.scrollToIndex({ index: target, animated: true });
      setJumpYm(null);
    }
  }, [jumpYm, monthIndexMap]);

  const sticky = useMemo(
    () => rows.map((r, i) => (r.type === "header" ? i : -1)).filter((i) => i >= 0),
    [rows],
  );
  const geometry = useMemo(() => buildGridGeometry(rows, columns, cell), [rows, columns, cell]);
  const selectedPhotos = useMemo(
    () => photos.filter((p) => selected?.has(p.key)),
    [photos, selected],
  );
  const remoteSel = useMemo(
    () => selectedPhotos.filter((p) => Boolean(p.remoteId)),
    [selectedPhotos],
  );
  const localSel = useMemo(
    () =>
      selectedPhotos.filter((p) =>
        Boolean(p.assetId || p.key.startsWith("l-") || p.key.startsWith("q-")),
      ),
    [selectedPhotos],
  );

  // ---- gestos ----

  // La cuadrícula acompaña a los dedos; al soltar cambia de densidad conservando la foto pellizcada.
  const gridScale = useSharedValue(1);
  const scopeKeyRef = useRef("");
  const gridFocal = useSharedValue({ x: 0, y: 0 });
  const [pinchAnchor, setPinchAnchor] = useState<{
    scope: string;
    columns: number;
    rowIndex: number;
    offset: number;
    fromScale: number;
  } | null>(null);
  const gridStyle = useAnimatedStyle(() => ({
    transformOrigin: [gridFocal.value.x, gridFocal.value.y, 0],
    transform: [{ scale: gridScale.value }],
  }));

  const applyPinch = useCallback(
    (dir: -1 | 1, x: number, y: number, scale: number) => {
      const next = pinchLevel(columns, dir);
      if (next === columns) {
        gridScale.value = withTiming(1, { duration: 180 });
        return;
      }
      hapticSelection();
      const nextCell = width / next;
      const hit = hitTestPhoto(geometry, rows, x, y + scrollY.current, columns, cell);
      setPinchAnchor({
        scope: scopeKeyRef.current,
        columns: next,
        rowIndex: hit ?? -1,
        offset: nextCell / 2 - y,
        // Arranca con el tamaño que tenían las fotos bajo los dedos.
        fromScale: Math.max(0.6, Math.min(1.8, (scale * cell) / nextCell)),
      });
      setGridColumns(next);
    },
    [columns, setGridColumns, geometry, rows, cell, width, gridScale],
  );
  useLayoutEffect(() => {
    if (!pinchAnchor) return;
    gridScale.value = pinchAnchor.fromScale;
    gridScale.value = withTiming(1, { duration: 220 });
  }, [pinchAnchor, gridScale]);
  const pinch = useMemo(
    () =>
      Gesture.Pinch()
        .onStart((e) => {
          gridFocal.value = { x: e.focalX, y: e.focalY };
        })
        .onUpdate((e) => {
          gridScale.value = Math.max(0.75, Math.min(1.5, 1 + (e.scale - 1) * 0.6));
        })
        .onEnd((e) => {
          const { x, y } = gridFocal.value;
          if (e.scale > 1.2) runOnJS(applyPinch)(-1, x, y, gridScale.value);
          else if (e.scale < 0.8) runOnJS(applyPinch)(1, x, y, gridScale.value);
          else gridScale.value = withTiming(1, { duration: 180 });
        }),
    [applyPinch, gridFocal, gridScale],
  );

  const hitFromTouch = (e: GestureResponderEvent) => {
    const x = e.nativeEvent.pageX - gridPage.current.x;
    const y = e.nativeEvent.pageY - gridPage.current.y + scrollY.current;
    const idx = hitTestPhoto(geometry, rows, x, y, columns, cell);
    if (idx == null || idx === lastHitRow.current) return;
    lastHitRow.current = idx;
    const row = rows[idx];
    if (row?.type !== "photo") return;
    hapticSelection();
    setSelected((prev) => new Set(prev ?? []).add(row.key));
  };

  const beginSelect = useCallback((photo: HybridPhoto) => {
    lastHitRow.current = -1;
    hapticMedium();
    setSelected((prev) => new Set(prev ?? []).add(photo.key));
    setDragSelecting(true);
  }, []);

  const togglePhoto = useCallback((key: string) => {
    setSelected((prev) => {
      if (!prev) return prev;
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next.size ? next : null;
    });
  }, []);

  // Espejo de `rows` para que `toggleDay`/`renderItem` sean estables: FlashList
  // reutiliza celdas y recrea el árbol de items en cada render si `renderItem`
  // cambia de identidad.
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const geometryRef = useRef(geometry);
  geometryRef.current = geometry;

  const toggleDay = useCallback((headerRowIndex: number) => {
    const list = rowsRef.current;
    setSelected((prev) => {
      if (!prev) return prev;
      const next = new Set(prev);
      const keys: string[] = [];
      for (let i = headerRowIndex + 1; i < list.length && list[i].type === "photo"; i++) {
        keys.push(list[i].key);
      }
      const allIn = keys.length > 0 && keys.every((k) => next.has(k));
      for (const k of keys) {
        if (allIn) next.delete(k);
        else next.add(k);
      }
      return next.size ? next : null;
    });
  }, []);

  const onCellPress = useCallback(
    (photo: HybridPhoto) => {
      if (selectedRef.current) {
        togglePhoto(photo.key);
      } else {
        const index = rowsRef.current.findIndex((r) => r.type === "photo" && r.key === photo.key);
        const at = photoOffset(geometryRef.current, index, cell);
        const uri = photo.thumbUrl ?? photo.localUri;
        setViewerOrigin(
          at && uri
            ? {
                key: photo.key,
                rect: {
                  x: gridPage.current.x + at.x,
                  y: gridPage.current.y + at.y - scrollY.current,
                  width: cell - GRID_GAP,
                  height: cell - GRID_GAP,
                },
                source: {
                  uri,
                  cacheKey: photo.remoteId ? `thumb-${photo.remoteId}` : photo.key,
                },
              }
            : null,
        );
        // navigate y no push: un doble toque apilaría dos visores de la misma foto.
        router.navigate({
          pathname: "/media/[id]",
          params: {
            id: photo.remoteId ?? photo.key,
            photoKey: photo.key,
            albumId: albumFilter?.type === "remote" ? albumFilter.albumId : undefined,
            // Mantiene el carrusel dentro del mismo alcance de mes de la cuadrícula.
            before: timelineBefore,
            localUri: photo.localUri ?? "",
            assetId:
              photo.assetId ??
              (photo.key.startsWith("l-") || photo.key.startsWith("q-")
                ? photo.key.slice(2)
                : undefined),
            mediaType: photo.mediaType,
            syncStatus: photo.syncStatus,
            takenAt: String(photo.takenAt),
            width: String(photo.width),
            height: String(photo.height),
            durationMs: photo.durationMs != null ? String(photo.durationMs) : "",
            thumbhash: photo.thumbhash ?? "",
          },
        });
      }
    },
    [togglePhoto, albumFilter, timelineBefore, cell],
  );

  // ---- acciones de la barra contextual ----

  const downloadSelected = async () => {
    if (busyAction || !remoteSel.length) return;
    setBusyAction(true);
    try {
      await downloadMany(remoteSel.map((p) => p.remoteId as string));
      toast.success(t.gallery.downloadedN(remoteSel.length));
      setSelected(null);
    } catch {
      toast.error(t.viewer.downloadFailed);
    } finally {
      setBusyAction(false);
    }
  };

  const movePrivateSelected = () => {
    if (busyAction || !remoteSel.length) return;
    const ids = Array.from(new Set(remoteSel.map((p) => p.remoteId as string)));
    const run = async () => {
      setBusyAction(true);
      try {
        const localIds = await setPrivate(ids, true);
        toast.success(t.private.moved(ids.length));
        if (localIds.length > 0) {
          Alert.alert(t.private.localTitle, t.private.localBody(localIds.length), [
            { text: t.private.localKeep, style: "cancel" },
            {
              text: t.private.localDelete,
              style: "destructive",
              onPress: () => void deletePrivateLocalCopies(localIds).catch(() => {}),
            },
          ]);
        }
      } catch (err) {
        toast.error(toUserMessage(err));
      } finally {
        setSelected(null);
        void invalidateMediaLifecycleQueries(queryClient);
        useQueueEvents.getState().emit();
        setBusyAction(false);
      }
    };
    Alert.alert(t.private.title, t.private.moveConfirm(ids.length), [
      { text: "Cancelar", style: "cancel" },
      { text: t.private.move, onPress: () => void run() },
    ]);
  };

  const deleteSelected = () => {
    if (busyAction || !selectedPhotos.length) return;

    const localAssetIds = Array.from(
      new Set(
        localSel
          .map(
            (p) =>
              p.assetId ??
              (p.key.startsWith("l-") || p.key.startsWith("q-") ? p.key.slice(2) : null),
          )
          .filter((id): id is string => Boolean(id)),
      ),
    );
    const remoteIds = Array.from(
      new Set(remoteSel.map((p) => p.remoteId).filter((id): id is string => Boolean(id))),
    );

    // Caso 1: Solo locales (ninguno tiene remoteId)
    if (remoteIds.length === 0) {
      const n = localAssetIds.length || selectedPhotos.length;
      const runDeleteLocal = async () => {
        setBusyAction(true);
        try {
          const count = await deleteLocalAssets(localAssetIds);
          if (count > 0) {
            toast.success(t.gallery.deletedLocalN(count));
          } else {
            toast.error(t.viewer.deleteLocalDeviceError);
          }
          setSelected(null);
          void refreshLocal();
        } catch {
          toast.error(t.auth.genericError);
        } finally {
          setBusyAction(false);
        }
      };

      if (isWeb) {
        if (window.confirm(t.gallery.deleteLocalConfirm(n))) void runDeleteLocal();
        return;
      }

      Alert.alert(t.gallery.deleteAction, t.gallery.deleteLocalConfirm(n), [
        { text: "Cancelar", style: "cancel" },
        {
          text: t.gallery.deleteLocalAction,
          style: "destructive",
          onPress: () => void runDeleteLocal(),
        },
      ]);
      return;
    }

    // Caso 2: Solo remotos (ninguno tiene copia local)
    if (localAssetIds.length === 0) {
      const n = remoteIds.length;
      const runDeleteRemote = async () => {
        setBusyAction(true);
        try {
          await mapWithConcurrency(remoteIds, 5, async (id) => {
            await api.deleteMedia(id);
          });
          toast.success(t.gallery.deletedN(n));
          setSelected(null);
          void query.refetch();
        } catch {
          toast.error(t.auth.genericError);
        } finally {
          setBusyAction(false);
        }
      };

      if (isWeb) {
        if (window.confirm(t.gallery.deleteConfirm(n))) void runDeleteRemote();
        return;
      }

      Alert.alert(t.gallery.deleteAction, t.gallery.deleteConfirm(n), [
        { text: "Cancelar", style: "cancel" },
        {
          text: t.gallery.deleteAction,
          style: "destructive",
          onPress: () => void runDeleteRemote(),
        },
      ]);
      return;
    }

    // Caso 3: Mixto o elementos sincronizados (tienen tanto remoto como local)
    const runDeleteLocalOnly = async () => {
      setBusyAction(true);
      try {
        const count = await deleteLocalAssets(localAssetIds);
        if (count > 0) {
          toast.success(t.gallery.deletedLocalN(count));
        }
        setSelected(null);
        void refreshLocal();
        void query.refetch();
      } catch {
        toast.error(t.auth.genericError);
      } finally {
        setBusyAction(false);
      }
    };

    const runDeleteAll = async () => {
      setBusyAction(true);
      try {
        if (localAssetIds.length > 0) {
          await deleteLocalAssets(localAssetIds).catch(() => {});
        }
        if (remoteIds.length > 0) {
          await mapWithConcurrency(remoteIds, 5, async (id) => {
            await api.deleteMedia(id);
          });
        }
        toast.success(t.gallery.deletedN(selectedPhotos.length));
        setSelected(null);
        void refreshLocal();
        void query.refetch();
      } catch {
        toast.error(t.auth.genericError);
      } finally {
        setBusyAction(false);
      }
    };

    if (isWeb) {
      if (window.confirm(t.gallery.deleteConfirm(selectedPhotos.length))) {
        void runDeleteAll();
      }
      return;
    }

    Alert.alert(t.gallery.deleteAction, t.gallery.deleteMixedConfirm(selectedPhotos.length), [
      { text: "Cancelar", style: "cancel" },
      { text: t.gallery.deleteLocalAction, onPress: () => void runDeleteLocalOnly() },
      { text: t.gallery.deleteAction, style: "destructive", onPress: () => void runDeleteAll() },
    ]);
  };

  const isEmpty = !query.isPending && rows.length === 0;
  // La lista se mantiene montada mientras carga el mes y el estado de la vista
  // va encima como overlay opaco. Así no se enseña el swap a medias que dejaba
  // la cuadrícula en negro.
  const monthView = monthJumpView({
    hasMonthScope: !!timelineBefore && !albumFilter,
    isPending: query.isPending,
    isError: query.isError,
    rowCount: rows.length,
  });

  const scopeKey = `${timelineFilter}|${
    albumFilter ? `${albumFilter.type}:${albumFilter.albumId}` : "all"
  }|${syncedAlbumIds?.join(",") ?? "ALL"}`;
  scopeKeyRef.current = scopeKey;

  // Mes activo del salto temporal (`before` es el fin de mes en ISO).
  const scopeYm = useMemo(() => {
    if (!timelineBefore) return null;
    const d = new Date(timelineBefore);
    return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 7);
  }, [timelineBefore]);
  const scopeCount = scopeYm
    ? months.data?.months.find((m) => m.month === scopeYm)?.count
    : undefined;
  const clearMonthScope = useCallback(() => {
    setJumpYm(null);
    setTimelineBefore(undefined);
  }, []);

  // El álbum usa otra query y no admite el alcance `before`: al entrar en un
  // álbum se limpia el mes para no dejar un filtro invisible activo.
  useEffect(() => {
    if (albumFilter && timelineBefore) clearMonthScope();
  }, [albumFilter, timelineBefore, clearMonthScope]);

  // Props estables para FlashList: recrearlas en cada render fuerza a
  // recalcular layouts y a reconstruir el árbol de items visibles.
  const listKeyExtractor = useCallback((r: GalleryRow) => r.key, []);
  const listItemType = useCallback((r: GalleryRow) => r.type, []);
  const overrideItemLayout = useCallback(
    (layout: { span?: number }, item: GalleryRow) => {
      if (item.type === "header") layout.span = columns;
    },
    [columns],
  );
  const renderItem = useCallback(
    ({ item, index }: { item: GalleryRow; index: number }) => {
      if (item.type === "header") {
        return (
          <Pressable
            onPress={selected ? () => toggleDay(index) : undefined}
            disabled={!selected}
            className="px-3 bg-neutral-50 dark:bg-black justify-center"
            style={{ height: HEADER_HEIGHT }}
          >
            <View className="flex-1 flex-row items-center justify-between gap-2">
              <Text className="text-base font-bold text-neutral-900 dark:text-white">
                {item.label}
              </Text>
              {item.location ? (
                <Text
                  className="text-neutral-500 dark:text-neutral-400 text-xs font-medium text-right"
                  numberOfLines={1}
                >
                  {item.location}
                </Text>
              ) : null}
            </View>
          </Pressable>
        );
      }
      return (
        <PhotoCell
          photo={item.photo}
          size={cell}
          selecting={!!selected}
          selected={!!selected?.has(item.photo.key)}
          highPriority={index < 18}
          onPress={onCellPress}
          onLongPress={beginSelect}
        />
      );
    },
    [selected, cell, onCellPress, beginSelect, toggleDay],
  );

  return (
    <SafeAreaView className="flex-1 bg-neutral-50 dark:bg-black" edges={["top"]}>
      {selected ? (
        <View className="flex-row items-center gap-3 px-4 pt-2 pb-3">
          <Pressable
            onPress={() => setSelected(null)}
            accessibilityLabel={t.gallery.cancelSelection}
            hitSlop={8}
          >
            <X size={22} color="#525252" />
          </Pressable>
          <Text className="text-lg font-semibold text-neutral-900 dark:text-white flex-1">
            {t.gallery.selectedN(selected.size)}
          </Text>
          <Pressable
            onPress={() => void downloadSelected()}
            accessibilityLabel={t.gallery.downloadAction}
            hitSlop={8}
            disabled={!remoteSel.length || busyAction}
          >
            <Download size={20} color={remoteSel.length ? "#4f46e5" : "#d4d4d4"} />
          </Pressable>
          <Pressable
            onPress={() => setAddToAlbumOpen(true)}
            accessibilityLabel={t.albums.addToAlbum}
            hitSlop={8}
            disabled={!remoteSel.length || busyAction}
          >
            <FolderPlus size={20} color={remoteSel.length ? "#4f46e5" : "#d4d4d4"} />
          </Pressable>
          {!isWeb ? (
            <Pressable
              onPress={movePrivateSelected}
              accessibilityLabel={t.private.move}
              hitSlop={8}
              disabled={!remoteSel.length || busyAction}
            >
              <LockKeyhole size={20} color={remoteSel.length ? "#4f46e5" : "#d4d4d4"} />
            </Pressable>
          ) : null}
          <Pressable
            onPress={deleteSelected}
            accessibilityLabel={t.gallery.deleteAction}
            hitSlop={8}
            disabled={!selected?.size || busyAction}
          >
            <Trash2 size={20} color={selected?.size ? "#dc2626" : "#d4d4d4"} />
          </Pressable>
        </View>
      ) : (
        <View className="flex-row items-center justify-between px-4 pt-2 pb-3">
          <Text className="text-2xl font-bold text-neutral-900 dark:text-white">
            {t.tabs.photos}
          </Text>
          <View className="flex-row items-center gap-2">
            <Pressable
              onPress={() => router.push("/map")}
              accessibilityLabel={t.map.title}
              hitSlop={8}
              className="p-1 rounded-full active:bg-neutral-200 dark:active:bg-neutral-800"
            >
              <MapPin size={21} color="#737373" />
            </Pressable>
            <Pressable
              onPress={() => router.push("/search")}
              accessibilityLabel={t.search.title}
              hitSlop={8}
              className="p-1 rounded-full active:bg-neutral-200 dark:active:bg-neutral-800"
            >
              <Search size={21} color="#737373" />
            </Pressable>
            <SyncStatusAvatar />
          </View>
        </View>
      )}
      {selected ? null : (
        <Animated.View style={filtersStyle}>
          <View className="flex-row items-center px-4 pb-3">
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              className="flex-1"
              contentContainerStyle={{ gap: 8, paddingRight: 8 }}
            >
              {FILTER_KEYS.map(([f, label]) => (
                <Pressable
                  key={f}
                  onPress={() => setTimelineFilter(f)}
                  accessibilityLabel={label}
                  accessibilityRole="button"
                  className={`px-3 py-1.5 rounded-full border ${
                    timelineFilter === f
                      ? "bg-accent border-accent"
                      : "border-neutral-300 dark:border-neutral-700"
                  }`}
                >
                  <Text
                    className={`text-sm font-medium ${
                      timelineFilter === f ? "text-white" : "text-neutral-600 dark:text-neutral-300"
                    }`}
                  >
                    {label}
                  </Text>
                </Pressable>
              ))}
            </ScrollView>
            <View className="flex-row items-center pl-2">
              <Pressable
                onPress={() => setAlbumModalOpen(true)}
                accessibilityLabel={t.albums.filterByAlbum}
                hitSlop={8}
                className="relative"
              >
                <Folder
                  size={20}
                  color={
                    albumFilter || (syncedAlbumIds && syncedAlbumIds.length > 0)
                      ? "#4f46e5"
                      : "#737373"
                  }
                />
                {syncedAlbumIds && syncedAlbumIds.length > 0 ? (
                  <View
                    className="absolute rounded-full bg-accent items-center justify-center px-0.5"
                    style={{ top: -4, right: -4, minWidth: 14, height: 14 }}
                  >
                    <Text className="text-[9px] font-bold text-white">{syncedAlbumIds.length}</Text>
                  </View>
                ) : null}
              </Pressable>
              {syncedAlbumIds && syncedAlbumIds.length > 0 ? (
                <Pressable
                  onPress={() => setSyncedAlbumIds(null)}
                  hitSlop={8}
                  accessibilityLabel="Quitar filtro de álbumes"
                  className="pl-1"
                >
                  <X size={12} color="#737373" />
                </Pressable>
              ) : null}
            </View>
            {albumFilter ? null : (
              <Pressable
                onPress={() => setJumpOpen(true)}
                accessibilityLabel={t.gallery.jumpToMonth}
                hitSlop={8}
                className="pl-2"
              >
                <Calendar size={20} color="#737373" />
              </Pressable>
            )}
          </View>
        </Animated.View>
      )}
      {albumFilter ? (
        <View className="flex-row items-center justify-between mx-4 mb-2 px-3 py-1.5 rounded-xl bg-accent/10 border border-accent/20">
          <View className="flex-row items-center gap-2 flex-1 mr-2">
            <Folder size={15} color="#4f46e5" />
            <Text className="text-xs font-semibold text-accent" numberOfLines={1}>
              Álbum: {albumFilter.title}
            </Text>
          </View>
          <Pressable
            onPress={() => setAlbumFilter(null)}
            hitSlop={8}
            accessibilityLabel="Quitar filtro de álbum"
          >
            <X size={15} color="#4f46e5" />
          </Pressable>
        </View>
      ) : null}
      {scopeYm ? (
        <View className="flex-row items-center justify-between mx-4 mb-2 px-3 py-1.5 rounded-xl bg-accent/10 border border-accent/20">
          <View className="flex-row items-center gap-2 flex-1 mr-2">
            <Calendar size={15} color="#4f46e5" />
            <Text className="text-xs font-semibold text-accent" numberOfLines={1}>
              {t.gallery.monthScope(monthLabelUtc(scopeYm))}
              {scopeCount != null ? ` · ${t.gallery.monthScopeCount(scopeCount)}` : ""}
            </Text>
          </View>
          <Pressable
            onPress={clearMonthScope}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={t.gallery.monthBackToAll}
          >
            <View className="flex-row items-center gap-1">
              <Text className="text-xs font-semibold text-accent">
                {t.gallery.monthBackToAllShort}
              </Text>
              <X size={13} color="#4f46e5" />
            </View>
          </Pressable>
        </View>
      ) : null}
      {!selected ? <SmartSyncBanner /> : null}
      {selected || timelineFilter !== "all" || albumFilter ? null : <MemoriesBar />}
      <View className="flex-1">
        <GestureDetector gesture={pinch}>
          <View
            ref={gridRef}
            className="flex-1"
            onLayout={() => {
              gridRef.current?.measureInWindow((x, y) => {
                gridPage.current = { x, y };
              });
            }}
            onTouchMove={dragSelecting ? hitFromTouch : undefined}
            onTouchEnd={() => setDragSelecting(false)}
            onTouchCancel={() => setDragSelecting(false)}
          >
            <Animated.View style={[{ flex: 1 }, gridStyle]}>
              <FlashList<GalleryRow>
                key={`${scopeKey}|${columns}`}
                {...(pinchAnchor?.columns === columns &&
                pinchAnchor.scope === scopeKey &&
                pinchAnchor.rowIndex >= 0
                  ? {
                      initialScrollIndex: pinchAnchor.rowIndex,
                      initialScrollIndexParams: { viewOffset: pinchAnchor.offset },
                    }
                  : null)}
                ref={listRef}
                data={rows}
                keyExtractor={listKeyExtractor}
                numColumns={columns}
                stickyHeaderIndices={sticky}
                // FlashList v2 activa maintainVisibleContentPosition por defecto
                // (ScrollAnchor en y=1e6 + native maintain) y en la galería, que
                // pasa de 0 a miles de filas y reordena al escanear, provoca que
                // la lista arranque desplazada a un mes viejo y/o sin celdas.
                // La galería no es un chat: no necesita anclaje de contenido.
                maintainVisibleContentPosition={{ disabled: true }}
                scrollEnabled={!dragSelecting}
                getItemType={listItemType}
                overrideItemLayout={overrideItemLayout}
                // drawDistance acotado: cada celda de video decodifica un frame
                // (~8 MB transitorio); 2×viewport de margen dejaba decenas de
                // decodes concurrentes y el SO mataba la app por presión.
                drawDistance={Math.round(width)}
                removeClippedSubviews={Platform.OS !== "web"}
                onScroll={handleScroll}
                scrollEventThrottle={16}
                onEndReached={() => {
                  void loadMore();
                }}
                onEndReachedThreshold={0.8}
                refreshControl={
                  <RefreshControl
                    refreshing={query.isRefetching}
                    onRefresh={() => {
                      setTimelineBefore(undefined);
                      void query.refetch();
                      void refreshLocal();
                    }}
                  />
                }
                renderItem={renderItem}
              />
            </Animated.View>
            {rows.length > 20 && !albumFilter ? (
              <FastScrubber
                geometry={geometry}
                rows={rows}
                months={months.data?.months?.map((m) => ({ ym: m.month, count: m.count }))}
                onJumpBefore={(iso) => setTimelineBefore(iso)}
                onScrub={(i) => listRef.current?.scrollToIndex({ index: i, animated: false })}
              />
            ) : null}
          </View>
        </GestureDetector>
        {monthView === "loading-month" ? (
          <View
            className="absolute inset-0 items-center justify-center bg-neutral-50 dark:bg-black"
            accessibilityLiveRegion="polite"
          >
            <ActivityIndicator size="large" color="#4f46e5" />
            <Text className="text-sm text-neutral-500 mt-3">{t.gallery.monthLoading}</Text>
          </View>
        ) : monthView === "loading" ? (
          <View className="absolute inset-0 items-center justify-center bg-neutral-50 dark:bg-black">
            <ActivityIndicator size="large" color="#4f46e5" />
          </View>
        ) : monthView === "empty-month" ? (
          <View className="absolute inset-0 bg-neutral-50 dark:bg-black">
            <EmptyState
              title={t.gallery.monthEmptyTitle}
              body={t.gallery.monthEmptyBody}
              actionLabel={t.gallery.monthBackToAll}
              action={clearMonthScope}
            />
          </View>
        ) : monthView === "error" ? (
          <View className="absolute inset-0 bg-neutral-50 dark:bg-black">
            <EmptyState
              title={t.gallery.monthErrorTitle}
              body={t.gallery.monthErrorBody}
              actionLabel={t.gallery.monthRetry}
              action={() => void query.refetch()}
            />
          </View>
        ) : isEmpty ? (
          <View className="absolute inset-0 bg-neutral-50 dark:bg-black">
            <EmptyState
              title={albumFilter ? "Álbum sin fotos" : t.gallery.emptyTitle}
              body={
                albumFilter
                  ? "Este álbum no tiene fotos o videos disponibles."
                  : t.gallery.emptyBody
              }
              actionLabel={albumFilter ? "Ver todas las fotos" : t.gallery.emptyAction}
              action={
                albumFilter ? () => setAlbumFilter(null) : () => router.push("/(tabs)/backup")
              }
            />
          </View>
        ) : null}
      </View>
      <Modal
        visible={jumpOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setJumpOpen(false)}
      >
        <Pressable className="flex-1 bg-black/40" onPress={() => setJumpOpen(false)} />
        <View className="bg-white dark:bg-neutral-900 rounded-t-3xl px-6 pt-4 pb-8 max-h-[60%]">
          <View className="w-10 h-1.5 rounded-full bg-neutral-300 self-center mb-4" />
          <Text className="text-xl font-bold text-neutral-900 dark:text-white mb-2">
            {t.gallery.jumpToMonth}
          </Text>
          <FlatList
            data={months.data?.months ?? []}
            keyExtractor={(m) => m.month}
            ListHeaderComponent={
              timelineBefore ? (
                <Pressable
                  className="flex-row justify-between items-center py-3 border-b border-neutral-100 dark:border-neutral-800"
                  onPress={() => {
                    setJumpOpen(false);
                    clearMonthScope();
                  }}
                >
                  <Text className="text-base font-semibold text-accent">
                    {t.gallery.monthBackToAll}
                  </Text>
                </Pressable>
              ) : null
            }
            ListEmptyComponent={
              <Text className="text-sm text-neutral-500 py-6 text-center">
                {months.isPending ? "…" : t.gallery.jumpEmpty}
              </Text>
            }
            renderItem={({ item }) => {
              const active = scopeYm === item.month;
              return (
                <Pressable
                  className={`flex-row justify-between items-center py-3 border-b border-neutral-100 dark:border-neutral-800 ${
                    active ? "bg-accent/5" : ""
                  }`}
                  accessibilityState={{ selected: active }}
                  onPress={() => {
                    setJumpOpen(false);
                    jumpToMonth(item.month);
                  }}
                >
                  <View className="flex-row items-center gap-2">
                    {active ? <Check size={16} color="#4f46e5" /> : null}
                    <Text
                      className={`text-base ${
                        active ? "text-accent font-semibold" : "text-neutral-900 dark:text-white"
                      }`}
                    >
                      {monthLabelUtc(item.month)}
                    </Text>
                  </View>
                  <Text className="text-sm text-neutral-500">{item.count}</Text>
                </Pressable>
              );
            }}
          />
        </View>
      </Modal>

      <AddToAlbumModal
        visible={addToAlbumOpen}
        mediaIds={remoteSel.map((p) => p.remoteId as string)}
        onClose={() => setAddToAlbumOpen(false)}
        onSuccess={() => setSelected(null)}
      />

      <SelectAlbumsModal
        visible={albumModalOpen}
        activeFilter={albumFilter}
        onSelect={setAlbumFilter}
        onClose={() => setAlbumModalOpen(false)}
      />

      {isWeb && isDraggingOver ? (
        <View
          pointerEvents="none"
          className="absolute inset-0 z-50 bg-black/60 items-center justify-center p-6"
        >
          <View className="rounded-2xl border-2 border-dashed border-white/80 bg-neutral-900/90 px-8 py-10 items-center max-w-sm">
            <Upload size={48} color="#ffffff" />
            <Text className="text-lg font-bold text-white text-center mt-4">
              Suelta tus fotos o vídeos aquí para respaldarlos
            </Text>
          </View>
        </View>
      ) : null}
    </SafeAreaView>
  );
}
