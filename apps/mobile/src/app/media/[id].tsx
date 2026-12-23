import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Image } from "expo-image";
import { router, useLocalSearchParams } from "expo-router";
import {
  Camera,
  ChevronLeft,
  ChevronRight,
  Crop,
  Download,
  ExternalLink,
  FolderPlus,
  Heart,
  Info,
  MapPin,
  Plus,
  ScanText,
  Share2,
  Sparkles,
  Trash2,
  X,
} from "lucide-react-native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  type AlertButton,
  AppState,
  BackHandler,
  FlatList,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withSequence,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { toast } from "sonner-native";
import { api } from "../../api/client";
import { t } from "../../i18n/es";
import { resolveActiveIndex } from "../../lib/carousel-anchor";
import { formatBytes, formatDateTime, formatDuration } from "../../lib/format";
import { deleteLocalAsset, hasLocalCopy } from "../../lib/free-space";
import { hapticLight } from "../../lib/haptics";
import { invalidateMediaLifecycleQueries } from "../../lib/query-client";
import { saveDownload } from "../../lib/save-download";
import { useSettings } from "../../lib/store";
import { NEUTRAL_THUMBHASH, thumbhashPlaceholder } from "../../lib/thumbhash-placeholder";
import { type AlbumFilter, useHybridGallery } from "../../lib/use-hybrid-gallery";
import { toUserMessage } from "../../lib/user-message";
import { playableVideoUri } from "../../lib/video-source";
import { takeViewerOrigin } from "../../lib/viewer-origin";
import { fittedRect, type ViewerRect } from "../../lib/viewer-physics";
import { photosOfPerson } from "../../people/queries";
import { usePeople } from "../../people/state";
import { getRemoteIdsByAssetIds } from "../../queue/db";
import { Button, PhotoEditorModal, ShareMediaModal } from "../../ui";
import { AddToAlbumModal } from "../../ui/AddToAlbumModal";
import { DockButton } from "../../ui/DockButton";
import { HeroTransition } from "../../ui/HeroTransition";
import { InfoRow } from "../../ui/InfoRow";
import { MediaPage } from "../../ui/MediaPage";
import type { DismissFrame } from "../../ui/use-swipe-dismiss";
import { DOCK_CLEARANCE, VideoPage } from "../../ui/VideoPage";
import type { CarouselItem } from "../../ui/viewer-types";
import { WebImageViewer } from "../../ui/WebImageViewer";
import { WebVideoPlayer } from "../../ui/WebVideoPlayer";
import { ZoomableImage } from "../../ui/ZoomableImage";

export default function MediaViewer() {
  const params = useLocalSearchParams<{
    id: string;
    /** `key` exacta de la celda tocada (única; el id puede repetirse entre copias). */
    photoKey?: string;
    albumId?: string;
    /** Alcance de salto temporal de la galería (`before` del timeline). */
    before?: string;
    localUri?: string;
    assetId?: string;
    mediaType?: "photo" | "video";
    syncStatus?: string;
    takenAt?: string;
    width?: string;
    height?: string;
    durationMs?: string;
    thumbhash?: string;
    /** Abierto desde una persona: el carrusel son sus fotos. */
    personId?: string;
    /** Abierto desde la carpeta privada. */
    private?: string;
  }>();
  const id = params.id;
  const isWeb = Platform.OS === "web";

  const { width } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const qc = useQueryClient();
  const [showInfo, setShowInfo] = useState(false);
  const [addToAlbumOpen, setAddToAlbumOpen] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [immersive, setImmersive] = useState(false);
  // Zoom activo en la página visible: el carrusel se bloquea para no robar el paneo.
  const [zoomed, setZoomed] = useState(false);
  const backdropOpacity = useSharedValue(isWeb ? 1 : 0);
  const barsOpacity = useSharedValue(isWeb ? 1 : 0);
  const contentOpacity = useSharedValue(isWeb ? 1 : 0);
  // Entrada y salida: la miniatura de la cuadrícula crece hasta la foto y vuelve a su celda.
  const [origin] = useState(() => (isWeb ? null : takeViewerOrigin(params.photoKey)));
  const [phase, setPhase] = useState<"opening" | "open" | "closing">(origin ? "opening" : "open");
  const [viewport, setViewport] = useState<ViewerRect | null>(null);
  const [closingFrom, setClosingFrom] = useState<ViewerRect | null>(null);
  const contentRef = useRef<View>(null);
  const chromeVisible =
    phase === "open" && !immersive && !editorOpen && !shareOpen && !addToAlbumOpen;

  useEffect(() => {
    barsOpacity.value = withTiming(chromeVisible ? 1 : 0, { duration: 180 });
  }, [chromeVisible, barsOpacity]);

  const backdropStyle = useAnimatedStyle(() => ({
    backgroundColor: `rgba(0, 0, 0, ${backdropOpacity.value})`,
  }));
  const contentStyle = useAnimatedStyle(() => ({ opacity: contentOpacity.value }));

  // biome-ignore lint/correctness/useExhaustiveDependencies: animación de entrada, una sola vez
  useEffect(() => {
    if (isWeb) return;
    backdropOpacity.value = withTiming(1, { duration: 220 });
    if (!origin) contentOpacity.value = withTiming(1, { duration: 180 });
  }, []);
  const onHeroOpened = useCallback(() => {
    contentOpacity.value = 1;
    setPhase("open");
  }, [contentOpacity]);
  const barsStyle = useAnimatedStyle(() => ({ opacity: barsOpacity.value }));

  // El carrusel respeta el filtro activo de la galería (favoritos incluidos) o el álbum si viene de uno.
  const filter = useSettings((s) => s.timelineFilter);
  const albumFilter = useSettings((s) => s.albumFilter);

  const activeAlbumFilter = useMemo<AlbumFilter | null>(() => {
    if (params.albumId) {
      if (albumFilter && albumFilter.albumId === params.albumId) return albumFilter;
      return { type: "local", albumId: params.albumId, title: "" };
    }
    return albumFilter;
  }, [params.albumId, albumFilter]);

  // El alcance de mes viaja como param: sin él el carrusel se montaba sobre la
  // primera página del timeline y una foto de un mes antiguo no aparecía en
  // `items` (sin swipe). Con el mismo `before` reutiliza la query cacheada.
  const { photos, query: timeline } = useHybridGallery(
    filter,
    activeAlbumFilter,
    params.before || undefined,
  );

  const albumDetailQuery = useQuery({
    queryKey: ["album", params.albumId],
    queryFn: () => (params.albumId ? api.albumDetail(params.albumId) : null),
    enabled: Boolean(params.albumId),
    staleTime: 60_000,
  });

  // Cambia con la base de caras: por eso figura en las dependencias.
  const peopleTick = usePeople((s) => s.tick);
  const personItems = useMemo<CarouselItem[] | null>(() => {
    if (!params.personId) return null;
    const rows = photosOfPerson(Number(params.personId));
    const remoteIds = getRemoteIdsByAssetIds(rows.map((r) => r.assetId));
    return rows.map((r) => {
      const remoteId = remoteIds.get(r.assetId) ?? null;
      return {
        id: remoteId ?? `l-${r.assetId}`,
        key: `l-${r.assetId}`,
        originalUrl: r.uri,
        thumbUrl: r.uri,
        thumbhash: NEUTRAL_THUMBHASH,
        mediaType: "photo" as const,
        width: r.width,
        height: r.height,
        durationMs: null,
        takenAt: r.takenAt,
        dateGroup: new Date(r.takenAt).toISOString().slice(0, 10),
        city: null,
        isFavorite: false,
        isScreenshot: false,
        isDocument: false,
        syncStatus: remoteId ? ("SYNCED" as const) : ("LOCAL_ONLY" as const),
        localUri: r.uri,
        remoteId,
        assetId: r.assetId,
      };
    });
  }, [params.personId, peopleTick]);

  const items = useMemo<CarouselItem[]>(() => {
    if (personItems) return personItems;
    if (photos.length > 0) {
      return photos.map((p) => ({
        id: p.remoteId ?? p.key,
        key: p.key,
        originalUrl: p.localUri ?? null,
        thumbUrl: p.thumbUrl ?? p.localUri ?? "",
        thumbhash: p.thumbhash || "LEHV6nWB2yk8pyo0adR*.7kCMdnj",
        mediaType: p.mediaType,
        width: p.width,
        height: p.height,
        durationMs: p.durationMs,
        takenAt: p.takenAt,
        dateGroup: new Date(p.takenAt).toISOString().slice(0, 10),
        city: p.remote?.city ?? null,
        isFavorite: p.remote?.isFavorite ?? false,
        isScreenshot: p.remote?.isScreenshot ?? false,
        isDocument: p.remote?.isDocument ?? false,
        syncStatus: p.syncStatus,
        localUri: p.localUri,
        remoteId: p.remoteId,
        assetId:
          p.assetId ?? (p.key.startsWith("l-") || p.key.startsWith("q-") ? p.key.slice(2) : null),
      }));
    }
    if (params.albumId && albumDetailQuery.data?.items) {
      return albumDetailQuery.data.items.map((it) => ({
        ...it,
        key: it.id,
        syncStatus: "SYNCED" as const,
        localUri: null,
        remoteId: it.id,
        assetId: null,
      }));
    }
    return (timeline.data?.pages.flatMap((p) => p.items) ?? []).map((it) => ({
      ...it,
      key: it.id,
      syncStatus: "SYNCED" as const,
      localUri: null,
      remoteId: it.id,
      assetId: null,
    }));
  }, [personItems, photos, params.albumId, albumDetailQuery.data, timeline.data]);

  // Carrusel solo cuando el timeline/galería ya resolvió y contiene el id pedido
  // Primero la `key` exacta de la celda tocada (única); el id/remoteId puede repetirse entre copias.
  const keyIndex = params.photoKey ? items.findIndex((i) => i.key === params.photoKey) : -1;
  const foundIndex =
    keyIndex >= 0
      ? keyIndex
      : items.findIndex((i) => i.id === id || i.key === id || (i.remoteId && i.remoteId === id));
  const carousel = foundIndex >= 0;

  // Índice web cuando se visualiza en navegador
  const [webIndex, setWebIndex] = useState<number | null>(null);

  useEffect(() => {
    if (isWeb && foundIndex >= 0 && webIndex === null) {
      setWebIndex(foundIndex);
    }
  }, [isWeb, foundIndex, webIndex]);

  const currentWebIndex = webIndex ?? (foundIndex >= 0 ? foundIndex : 0);

  // activeIndex = última página a la que se deslizó; antes de deslizar es la del id.
  // Anclado a la `key` del elemento (no a una posición): si la lista cambia mientras el visor está
  // abierto, el usuario sigue viendo el mismo elemento en vez de otro.
  const [anchorKey, setAnchorKey] = useState<string | null>(null);
  const itemKeys = useMemo(() => items.map((i) => i.key), [items]);
  const activeIndex = isWeb ? currentWebIndex : resolveActiveIndex(itemKeys, anchorKey, foundIndex);
  const carouselRef = useRef<FlatList<CarouselItem>>(null);
  const shownIndexRef = useRef<number | null>(null);
  useEffect(() => {
    if (isWeb || !carousel) return;
    if (shownIndexRef.current === null) {
      shownIndexRef.current = activeIndex;
      return;
    }
    if (shownIndexRef.current !== activeIndex) {
      // La lista se reordenó bajo el elemento activo: reubicar el carrusel sin animar.
      shownIndexRef.current = activeIndex;
      carouselRef.current?.scrollToOffset({ offset: width * activeIndex, animated: false });
    }
  }, [activeIndex, carousel, width]);

  const activeItem =
    carousel && items.length > 0 && activeIndex >= 0 && activeIndex < items.length
      ? items[activeIndex]
      : null;
  const activeId = activeItem?.id ?? id;

  const closingRef = useRef(false);
  const activeKey = activeItem?.key ?? params.photoKey;
  const heroSize = {
    width: activeItem?.width ?? (Number(params.width) || 0),
    height: activeItem?.height ?? (Number(params.height) || 0),
  };
  const heroIsVideo = (activeItem?.mediaType ?? params.mediaType) === "video";
  const heroViewport = (): ViewerRect | null =>
    viewport && heroIsVideo
      ? {
          ...viewport,
          height: viewport.height - Math.max(insets.bottom, 16) - DOCK_CLEARANCE,
        }
      : viewport;

  const openRect = heroViewport();

  const closeRef = useRef<(frame?: DismissFrame) => void>(() => {});
  closeRef.current = (frame) => {
    if (closingRef.current) return;
    closingRef.current = true;
    if (isWeb) {
      router.back();
      return;
    }
    const area = heroViewport();
    setPhase("closing");
    backdropOpacity.value = withTiming(0, { duration: 220 });
    // Solo vuelve a la celda si sigue siendo la misma foto; tras deslizar a otra, se desvanece.
    if (origin && area && activeKey === origin.key) {
      contentOpacity.value = 0;
      setClosingFrom(fittedRect(area, heroSize.width, heroSize.height, frame));
      return;
    }
    const goBack = () => router.back();
    contentOpacity.value = withTiming(0, { duration: 180 }, () => runOnJS(goBack)());
  };
  const close = useCallback((frame?: DismissFrame) => closeRef.current(frame), []);

  useEffect(() => {
    if (params.private !== "1") return;
    // La carpeta se bloquea al salir de la app: el visor no puede quedarse abierto encima.
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "background") router.back();
    });
    return () => sub.remove();
  }, [params.private]);

  useEffect(() => {
    if (isWeb) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      closeRef.current();
      return true;
    });
    return () => sub.remove();
  }, [isWeb]);

  const activeRemoteId =
    activeItem?.remoteId ??
    (!activeId.startsWith("l-") && !activeId.startsWith("q-") ? activeId : null);
  // Un item con copia local pero ya respaldado sigue siendo remoto: conserva
  // EXIF, favoritos y acciones de nube. Solo es local si no tiene remoteId.
  const isLocalItem = !activeRemoteId;

  const activeAssetId =
    activeItem?.assetId ??
    params.assetId ??
    (activeId.startsWith("l-") || activeId.startsWith("q-") ? activeId.slice(2) : null);

  const hasLocal = Boolean(
    activeAssetId ||
      activeItem?.localUri ||
      params.localUri ||
      (activeRemoteId && hasLocalCopy(activeRemoteId)),
  );
  const isPureLocal = !activeRemoteId;

  const canGoPrev = isWeb && items.length > 1 && currentWebIndex > 0;
  const canGoNext = isWeb && items.length > 1 && currentWebIndex < items.length - 1;

  const goPrev = useCallback(() => {
    if (currentWebIndex > 0) setWebIndex(currentWebIndex - 1);
  }, [currentWebIndex]);

  const goNext = useCallback(() => {
    if (currentWebIndex < items.length - 1) setWebIndex(currentWebIndex + 1);
  }, [currentWebIndex, items.length]);

  // Precarga de elementos adyacentes en Web
  useEffect(() => {
    if (!isWeb || items.length === 0) return;
    const prevIdx = currentWebIndex - 1;
    const nextIdx = currentWebIndex + 1;
    if (prevIdx >= 0 && items[prevIdx]) {
      void qc.prefetchQuery({
        queryKey: ["media", items[prevIdx].id],
        queryFn: () => api.mediaDetail(items[prevIdx].id),
        staleTime: 60_000,
      });
    }
    if (nextIdx < items.length && items[nextIdx]) {
      void qc.prefetchQuery({
        queryKey: ["media", items[nextIdx].id],
        queryFn: () => api.mediaDetail(items[nextIdx].id),
        staleTime: 60_000,
      });
    }
  }, [isWeb, currentWebIndex, items, qc]);

  const filmstripRef = useRef<ScrollView>(null);

  useEffect(() => {
    if (!isWeb || !filmstripRef.current || items.length <= 1) return;
    filmstripRef.current.scrollTo({
      x: Math.max(0, currentWebIndex * 54 - 200),
      animated: true,
    });
  }, [isWeb, currentWebIndex, items.length]);

  const detail = useQuery({
    queryKey: ["media", activeId],
    queryFn: () => api.mediaDetail(activeId),
    enabled: Boolean(activeId && !activeId.startsWith("l-") && !activeId.startsWith("q-")),
    staleTime: 60_000,
  });

  const localMedia = useMemo(() => {
    // Tras deslizar, los datos son los de la foto visible y no los de la que se abrió.
    const uri = activeItem ? activeItem.localUri : params.localUri;
    if (!uri) return null;
    const mediaType = activeItem?.mediaType ?? params.mediaType ?? "photo";
    const durationMs = activeItem ? activeItem.durationMs : Number(params.durationMs) || null;
    const takenAt = activeItem?.takenAt ?? (Number(params.takenAt) || Date.now());
    const ext = uri.split(".").pop()?.toLowerCase() || (mediaType === "video" ? "mp4" : "jpg");
    return {
      id: activeItem?.id ?? id ?? "local",
      originalUrl: uri,
      thumbUrl: uri,
      thumbhash: activeItem?.thumbhash || params.thumbhash || "LEHV6nWB2yk8pyo0adR*.7kCMdnj",
      mediaType,
      width: activeItem?.width || Number(params.width) || 1920,
      height: activeItem?.height || Number(params.height) || 1080,
      durationMs,
      takenAt,
      createdAt: takenAt,
      fileSize: 0,
      ext,
      mimeType: mediaType === "video" ? "video/mp4" : "image/jpeg",
      isFavorite: false,
      caption: null,
      tags: [] as string[],
      syncStatus: activeItem?.syncStatus ?? params.syncStatus ?? "LOCAL_ONLY",
      cameraModel: null,
      cameraMake: null,
      lensModel: null,
      focalLength: null,
      fNumber: null,
      iso: null,
      exposureTime: null,
      latitude: null,
      longitude: null,
      locationName: null,
      previewUrl: null as string | null,
    };
  }, [params, id, activeItem]);

  const d =
    (isLocalItem ? localMedia : null) ??
    detail.data ??
    (activeItem
      ? {
          id: activeItem.id,
          // Un video nunca debe caer a la miniatura (WebP): ExoPlayer no la reproduce.
          originalUrl:
            activeItem.localUri ||
            activeItem.originalUrl ||
            (activeItem.mediaType === "video" ? "" : activeItem.thumbUrl),
          thumbUrl: activeItem.thumbUrl,
          previewUrl: (activeItem as any).previewUrl || null,
          thumbhash: activeItem.thumbhash,
          mediaType: activeItem.mediaType,
          width: activeItem.width,
          height: activeItem.height,
          durationMs: activeItem.durationMs,
          takenAt: activeItem.takenAt,
          createdAt: activeItem.takenAt,
          fileSize: 0,
          ext: activeItem.mediaType === "video" ? "mp4" : "jpg",
          mimeType: activeItem.mediaType === "video" ? "video/mp4" : "image/jpeg",
          isFavorite: activeItem.isFavorite,
          caption: null,
          tags: [] as string[],
          syncStatus: "SYNCED" as const,
          cameraModel: null,
          cameraMake: null,
          lensModel: null,
          focalLength: null,
          fNumber: null,
          iso: null,
          exposureTime: null,
          latitude: null,
          longitude: null,
          locationName: null,
        }
      : null) ??
    localMedia;

  const currentOriginalUrl =
    (isLocalItem ? localMedia?.originalUrl : undefined) ||
    activeItem?.localUri ||
    detail.data?.originalUrl ||
    (d?.originalUrl && !d.originalUrl.includes("/thumbs/") ? d.originalUrl : undefined) ||
    (activeItem?.originalUrl && !activeItem.originalUrl.includes("/thumbs/")
      ? activeItem.originalUrl
      : undefined) ||
    d?.thumbUrl ||
    activeItem?.thumbUrl;
  const currentPreviewUrl =
    detail.data?.previewUrl || (activeItem as any)?.previewUrl || d?.previewUrl || null;
  const currentThumbUrl =
    activeItem?.thumbUrl ||
    activeItem?.localUri ||
    (isLocalItem ? localMedia?.thumbUrl : undefined) ||
    d?.thumbUrl ||
    "";
  const currentThumbhash =
    activeItem?.thumbhash || (isLocalItem ? localMedia?.thumbhash : undefined) || d?.thumbhash;
  const currentMediaType =
    (detail.data?.mediaType as "photo" | "video" | undefined) ??
    (activeItem?.mediaType as "photo" | "video" | undefined) ??
    (isLocalItem ? localMedia?.mediaType : undefined) ??
    (d?.mediaType as "photo" | "video" | undefined) ??
    (params.mediaType as "photo" | "video" | undefined) ??
    (params.durationMs ? "video" : undefined) ??
    (activeItem?.durationMs ? "video" : undefined) ??
    (detail.data?.durationMs ? "video" : undefined) ??
    "photo";

  const [captionInput, setCaptionInput] = useState("");
  const [newTagInput, setNewTagInput] = useState("");
  const [showAddTag, setShowAddTag] = useState(false);

  useEffect(() => {
    if (d) {
      setCaptionInput(d.caption ?? "");
    }
  }, [d]);

  const updateMeta = useMutation({
    mutationFn: (body: { caption?: string | null; tags?: string[] }) =>
      api.updateMedia(activeId, body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["media", activeId] });
      void qc.invalidateQueries({ queryKey: ["tags"] });
      void qc.invalidateQueries({ queryKey: ["search"] });
      toast.success("Información actualizada");
    },
    onError: (err: Error) => toast.error(toUserMessage(err)),
  });

  const autoTagMutation = useMutation({
    mutationFn: () => api.autoTagMedia(activeId),
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: ["media", activeId] });
      void qc.invalidateQueries({ queryKey: ["tags"] });
      void qc.invalidateQueries({ queryKey: ["search"] });
      if (res.tags.length > 0) {
        toast.success(t.viewer.autoTagSuccess);
      } else {
        toast.info(t.viewer.autoTagFailed);
      }
    },
    onError: (err: Error) => toast.error(toUserMessage(err, t.viewer.autoTagFailed)),
  });

  const ocrMutation = useMutation({
    mutationFn: () => api.ocrMedia(activeId),
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: ["media", activeId] });
      void qc.invalidateQueries({ queryKey: ["search"] });
      if (res.ocrText) {
        toast.success(t.viewer.ocrSuccess);
      } else {
        toast.info(t.viewer.ocrEmpty);
      }
    },
    onError: (err: Error) => toast.error(toUserMessage(err, t.viewer.ocrFailed)),
  });

  const isFav =
    items[activeIndex]?.id === activeId ? items[activeIndex]?.isFavorite : (d?.isFavorite ?? false);

  const fav = useMutation({
    mutationFn: api.toggleFavorite,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["timeline"] });
      void qc.invalidateQueries({ queryKey: ["media", activeId] });
    },
  });

  const del = useMutation({
    mutationFn: api.deleteMedia,
    onSuccess: () => {
      void invalidateMediaLifecycleQueries(qc);
      toast(t.viewer.movedToTrash, {
        action: {
          label: t.viewer.undo,
          onClick: () =>
            void api.restoreMedia(activeId).then(() => {
              void invalidateMediaLifecycleQueries(qc);
            }),
        },
      });
      close();
    },
  });

  const [downloading, setDownloading] = useState(false);
  const onDownload = async () => {
    if (downloading) return;
    setDownloading(true);
    try {
      const { url, filename } = await api.downloadMedia(activeId);
      await saveDownload(url, filename);
      toast.success(t.viewer.downloadDone);
    } catch {
      toast.error(t.viewer.downloadFailed);
    } finally {
      setDownloading(false);
    }
  };

  const onDeletePress = () => {
    // Caso 1: Elemento puramente local (no respaldado aún en la nube)
    if (isPureLocal) {
      const targetAssetId = activeAssetId ?? activeId.replace(/^[lq]-/, "");
      const doDeleteLocal = async () => {
        try {
          const ok = await deleteLocalAsset(targetAssetId);
          if (ok) {
            toast.success(t.viewer.deleteLocalDeviceDone);
            close();
          } else {
            toast.error(t.viewer.deleteLocalDeviceError);
          }
        } catch {
          toast.error(t.viewer.deleteLocalDeviceError);
        }
      };

      if (Platform.OS === "web") {
        if (window.confirm(t.viewer.deleteLocalConfirm)) {
          void doDeleteLocal();
        }
        return;
      }

      Alert.alert(t.viewer.deleteTitle, t.viewer.deleteLocalConfirm, [
        { text: "Cancelar", style: "cancel" },
        {
          text: t.viewer.deleteLocalAction,
          style: "destructive",
          onPress: () => void doDeleteLocal(),
        },
      ]);
      return;
    }

    // Caso 2: Web (sin cámara local que borrar; directo a papelera con deshacer)
    if (Platform.OS === "web") {
      if (activeRemoteId) {
        if (activeAssetId) {
          void deleteLocalAsset(activeAssetId).catch(() => {});
        }
        del.mutate(activeRemoteId);
      }
      return;
    }

    // Caso 3: Nativo con copia remota
    const buttons: AlertButton[] = [{ text: "Cancelar", style: "cancel" }];
    if (hasLocal && activeAssetId) {
      buttons.push({
        text: t.viewer.deleteLocal,
        onPress: async () => {
          const ok = await deleteLocalAsset(activeAssetId);
          if (ok) toast.success(t.viewer.deleteLocalDone);
          else toast(t.viewer.deleteLocalNone);
        },
      });
    }
    buttons.push({
      text: t.viewer.moveToTrash,
      style: "destructive",
      onPress: async () => {
        if (hasLocal && activeAssetId) {
          await deleteLocalAsset(activeAssetId).catch(() => {});
        }
        if (activeRemoteId) {
          del.mutate(activeRemoteId);
        }
      },
    });

    Alert.alert(
      t.viewer.deleteTitle,
      hasLocal ? t.viewer.deleteSyncedPrompt : t.viewer.moveToTrashConfirm,
      buttons,
    );
  };

  const isVideo = currentMediaType === "video";

  // Atajos de teclado en Web (navegación, reproducción, borrado y pantalla completa)
  useEffect(() => {
    if (!isWeb) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      // Guarda 1: Ignorar si hay teclas modificadoras para no secuestrar atajos del navegador (ej. Cmd+F)
      if (e.metaKey || e.ctrlKey || e.altKey) {
        return;
      }

      // Guarda 2: Ignorar si el foco está en un campo editable
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }

      // Guarda 3: Ignorar si hay algún modal secundario abierto
      if (shareOpen || addToAlbumOpen || editorOpen || showInfo) {
        return;
      }

      if (e.key === "ArrowLeft") {
        setWebIndex((curr) => {
          const idx = curr ?? (foundIndex >= 0 ? foundIndex : 0);
          return idx > 0 ? idx - 1 : idx;
        });
      } else if (e.key === "ArrowRight") {
        setWebIndex((curr) => {
          const idx = curr ?? (foundIndex >= 0 ? foundIndex : 0);
          return idx < items.length - 1 ? idx + 1 : idx;
        });
      } else if (e.key === "Escape") {
        close();
      } else if (e.key === " ") {
        if (isVideo) {
          e.preventDefault();
          const video = typeof document !== "undefined" ? document.querySelector("video") : null;
          if (video) {
            const isPlaying = !video.paused || (video as any).playing === true;
            if (isPlaying) {
              video.pause();
            } else {
              void video.play().catch(() => {});
            }
          }
        }
      } else if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        onDeletePress();
      } else if (e.key === "f" || e.key === "F") {
        e.preventDefault();
        if (typeof document !== "undefined") {
          if (!document.fullscreenElement) {
            document.documentElement.requestFullscreen?.().catch(() => {});
          } else {
            document.exitFullscreen?.().catch(() => {});
          }
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    isWeb,
    items.length,
    foundIndex,
    isVideo,
    onDeletePress,
    shareOpen,
    addToAlbumOpen,
    editorOpen,
    showInfo,
  ]);

  const showSpinner = detail.isPending && !carousel && !isPureLocal;

  const heartScale = useSharedValue(0);
  const heartOpacity = useSharedValue(0);

  const heartAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ scale: heartScale.value }],
    opacity: heartOpacity.value,
  }));

  const triggerHeartAnimation = () => {
    heartScale.value = 0;
    heartOpacity.value = 1;
    heartScale.value = withSequence(
      withSpring(1.3, { damping: 10, stiffness: 220 }),
      withDelay(300, withTiming(0, { duration: 250 })),
    );
    heartOpacity.value = withDelay(400, withTiming(0, { duration: 250 }));
  };

  const onFavoritePress = () => {
    if (!isFav) {
      hapticLight();
      triggerHeartAnimation();
    }
    fav.mutate(activeId);
  };

  const handleSingleTap = useCallback(() => {
    setImmersive((v) => !v);
  }, []);

  const renderCarouselItem = useCallback(
    ({ item, index }: { item: CarouselItem; index: number }) => (
      <View style={{ width, height: "100%" }}>
        <MediaPage
          item={item}
          active={index === activeIndex}
          near={Math.abs(index - activeIndex) <= 1}
          onDismiss={close}
          onSingleTap={handleSingleTap}
          onZoomChange={index === activeIndex ? setZoomed : undefined}
          backdropOpacity={backdropOpacity}
          onDownload={onDownload}
        />
      </View>
    ),
    [width, activeIndex, close, handleSingleTap, setZoomed, backdropOpacity, onDownload],
  );

  const contextLocation = activeItem?.city ?? detail.data?.city ?? d?.locationName ?? null;
  const contextText = [d ? formatDateTime(d.takenAt) : null, contextLocation ?? d?.cameraModel]
    .filter(Boolean)
    .join(" · ");

  return (
    <SafeAreaView className="flex-1 bg-transparent" edges={["top"]}>
      <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, backdropStyle]} />
      <Animated.View style={barsStyle} pointerEvents={chromeVisible ? "auto" : "none"}>
        <View className="flex-row items-center justify-between px-4 py-2 z-10">
          <View className="flex-row items-center gap-3">
            <Pressable onPress={() => close()} accessibilityLabel="Cerrar" hitSlop={12}>
              <X color="#fff" size={20} />
            </Pressable>
            {items.length > 0 ? (
              <View className="bg-black/50 border border-white/15 rounded-full px-2.5 py-1">
                <Text className="text-white/90 text-xs font-medium">
                  {activeIndex + 1} / {items.length}
                </Text>
              </View>
            ) : null}
          </View>
          <View className="flex-row items-center gap-5">
            {activeRemoteId ? (
              <Pressable
                onPress={onFavoritePress}
                disabled={fav.isPending}
                accessibilityLabel={t.viewer.favorite}
                hitSlop={12}
              >
                <Heart color="#fff" size={22} fill={isFav ? "#f43f5e" : "none"} />
              </Pressable>
            ) : null}
            {activeRemoteId ? (
              <Pressable
                onPress={() => setAddToAlbumOpen(true)}
                accessibilityLabel={t.albums.addToAlbum}
                hitSlop={12}
              >
                <FolderPlus color="#fff" size={22} />
              </Pressable>
            ) : null}
            {activeRemoteId ? (
              <Pressable
                onPress={() => void onDownload()}
                disabled={downloading}
                accessibilityLabel={t.viewer.download}
                hitSlop={12}
              >
                {downloading ? (
                  <ActivityIndicator color="#fff" size="small" />
                ) : (
                  <Download color="#fff" size={22} />
                )}
              </Pressable>
            ) : null}
          </View>
        </View>
      </Animated.View>

      <Animated.View
        style={[{ flex: 1 }, contentStyle]}
        pointerEvents={phase === "open" ? "auto" : "none"}
      >
        {/* Mide la zona de la foto en coordenadas de ventana, las mismas que la celda. */}
        <View
          ref={contentRef}
          collapsable={false}
          pointerEvents="none"
          style={StyleSheet.absoluteFill}
          onLayout={() =>
            contentRef.current?.measureInWindow((x, y, w, h) =>
              setViewport({ x, y, width: w, height: h }),
            )
          }
        />
        {/* Corazón animado al marcar favorita */}
        <Animated.View
          pointerEvents="none"
          style={[
            {
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              justifyContent: "center",
              alignItems: "center",
              zIndex: 50,
            },
            heartAnimatedStyle,
          ]}
        >
          <Heart size={96} color="#f43f5e" fill="#f43f5e" />
        </Animated.View>

        {isWeb ? (
          <View className="flex-1 items-center justify-center relative px-2">
            {/* Flecha anterior */}
            {canGoPrev ? (
              <Pressable
                onPress={goPrev}
                hitSlop={16}
                className="absolute left-4 z-20 p-3 rounded-full bg-black/60 hover:bg-black/85 active:scale-95 text-white backdrop-blur-md transition"
                accessibilityLabel="Anterior"
              >
                <ChevronLeft size={28} color="#fff" />
              </Pressable>
            ) : null}

            {/* Renderizado de video o imagen */}
            {currentMediaType === "video" ? (
              (currentPreviewUrl || currentOriginalUrl) &&
              !(currentPreviewUrl || currentOriginalUrl)?.includes("/thumbs/") ? (
                <WebVideoPlayer
                  uri={currentPreviewUrl ?? currentOriginalUrl ?? ""}
                  fallbackUri={currentPreviewUrl ? currentOriginalUrl : null}
                  onDownload={onDownload}
                />
              ) : (
                <View className="flex-1 w-full h-full items-center justify-center relative">
                  {currentThumbUrl ? (
                    <Image
                      source={{ uri: currentThumbUrl }}
                      placeholder={thumbhashPlaceholder(currentThumbhash)}
                      style={{
                        maxWidth: "100%",
                        maxHeight: "85%",
                        width: "100%",
                        height: "100%",
                        opacity: 0.7,
                      }}
                      contentFit="contain"
                    />
                  ) : null}
                  <View className="absolute items-center justify-center">
                    <ActivityIndicator color="#fff" size="large" />
                  </View>
                </View>
              )
            ) : (
              <WebImageViewer
                uri={currentPreviewUrl || currentOriginalUrl}
                thumbUrl={currentThumbUrl}
                thumbhash={currentThumbhash}
              />
            )}

            {/* Flecha siguiente */}
            {canGoNext ? (
              <Pressable
                onPress={goNext}
                hitSlop={16}
                className="absolute right-4 z-20 p-3 rounded-full bg-black/60 hover:bg-black/85 active:scale-95 text-white backdrop-blur-md transition"
                accessibilityLabel="Siguiente"
              >
                <ChevronRight size={28} color="#fff" />
              </Pressable>
            ) : null}
          </View>
        ) : carousel ? (
          <FlatList
            ref={carouselRef}
            data={items}
            // `key` es único; `id` (remoteId) se repite si dos copias locales apuntan al mismo remoto.
            keyExtractor={(i) => i.key}
            testID="carousel"
            horizontal
            pagingEnabled
            scrollEnabled={!zoomed}
            snapToInterval={width}
            snapToAlignment="start"
            disableIntervalMomentum
            decelerationRate="fast"
            showsHorizontalScrollIndicator={false}
            initialScrollIndex={foundIndex >= 0 ? foundIndex : undefined}
            getItemLayout={(_, i) => ({ length: width, offset: width * i, index: i })}
            windowSize={2}
            initialNumToRender={2}
            maxToRenderPerBatch={2}
            removeClippedSubviews={Platform.OS !== "web"}
            updateCellsBatchingPeriod={50}
            extraData={activeIndex}
            onMomentumScrollEnd={(e) => {
              setZoomed(false);
              const idx = Math.round(e.nativeEvent.contentOffset.x / width);
              shownIndexRef.current = idx;
              setAnchorKey(items[idx]?.key ?? null);
            }}
            renderItem={renderCarouselItem}
          />
        ) : showSpinner ? (
          <View className="flex-1 items-center justify-center">
            <ActivityIndicator color="#fff" />
          </View>
        ) : !d ? (
          <View className="flex-1 items-center justify-center">
            <Text className="text-neutral-400">No encontrado</Text>
          </View>
        ) : d.mediaType === "video" ? (
          <VideoPage
            uri={playableVideoUri(d.originalUrl, d.previewUrl)}
            previewUri={d.previewUrl}
            onDownload={onDownload}
          />
        ) : (
          <ZoomableImage
            uri={d.previewUrl || d.originalUrl}
            previewUri={d.previewUrl}
            originalUri={d.originalUrl}
            thumbhash={d.thumbhash}
            active
            onDismiss={close}
            imageWidth={d.width}
            imageHeight={d.height}
            onSingleTap={() => setImmersive((v) => !v)}
            backdropOpacity={backdropOpacity}
          />
        )}
      </Animated.View>

      {origin && phase === "opening" ? (
        <HeroTransition
          source={origin.source}
          from={origin.rect}
          to={openRect && fittedRect(openRect, heroSize.width, heroSize.height)}
          onDone={onHeroOpened}
        />
      ) : null}
      {origin && closingFrom ? (
        <HeroTransition
          source={origin.source}
          from={closingFrom}
          to={origin.rect}
          onDone={() => router.back()}
        />
      ) : null}

      <Animated.View
        style={[
          {
            position: "absolute",
            left: 0,
            right: 0,
            alignItems: "center",
            zIndex: 30,
            bottom: Math.max(insets.bottom, 16) + (isWeb && items.length > 1 ? 76 : 0),
          },
          barsStyle,
        ]}
        pointerEvents={chromeVisible ? "box-none" : "none"}
      >
        {!showInfo && contextText ? (
          <View className="mb-2 rounded-full bg-black/50 px-3 py-1">
            <Text className="text-white/80 text-[11px] font-medium" numberOfLines={1}>
              {contextText}
            </Text>
          </View>
        ) : null}
        <View className="bg-black/75 border border-white/15 rounded-full px-5 py-2.5 flex-row items-center justify-center gap-6 shadow-2xl">
          <DockButton
            icon={<Share2 color="#fff" size={20} />}
            label="Compartir"
            onPress={() => setShareOpen(true)}
          />
          {d?.mediaType === "photo" ? (
            <DockButton
              icon={<Crop color="#fff" size={20} />}
              label="Editar"
              onPress={() => setEditorOpen(true)}
            />
          ) : null}
          {activeRemoteId ? (
            <DockButton
              icon={<Info color={showInfo ? "#14b8a6" : "#fff"} size={20} />}
              label="Info"
              onPress={() => setShowInfo((v) => !v)}
            />
          ) : null}
          <DockButton
            icon={
              del.isPending ? (
                <ActivityIndicator color="#fff" size="small" />
              ) : (
                <Trash2 color="#f87171" size={20} />
              )
            }
            label="Eliminar"
            onPress={onDeletePress}
            disabled={del.isPending}
          />
        </View>
      </Animated.View>

      {/* Tira inferior de miniaturas (filmstrip) en Web */}
      {isWeb && items.length > 1 ? (
        <View className="py-2.5 px-3 bg-black/70 backdrop-blur-md border-t border-white/10 z-20">
          <ScrollView
            ref={filmstripRef}
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ gap: 6, alignItems: "center" }}
          >
            {items.map((it, idx) => {
              const isCurrent = idx === currentWebIndex;
              return (
                <Pressable
                  key={it.id}
                  onPress={() => setWebIndex(idx)}
                  className={`w-12 h-12 rounded-lg overflow-hidden border-2 transition ${
                    isCurrent
                      ? "border-accent scale-105 shadow-md"
                      : "border-transparent opacity-60 hover:opacity-100"
                  }`}
                >
                  <Image
                    source={{ uri: it.thumbUrl }}
                    style={{ width: "100%", height: "100%" }}
                    contentFit="cover"
                  />
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      ) : null}

      <Modal
        visible={showInfo}
        transparent
        animationType="slide"
        onRequestClose={() => setShowInfo(false)}
      >
        <Pressable className="flex-1 bg-black/40" onPress={() => setShowInfo(false)} />
        <View className="bg-white dark:bg-neutral-900 rounded-t-3xl md:rounded-3xl px-6 pt-4 pb-10 w-full max-w-lg self-center">
          <View className="w-10 h-1.5 rounded-full bg-neutral-300 self-center mb-4" />
          <Text className="text-xl font-bold text-neutral-900 dark:text-white mb-4">
            {t.viewer.info}
          </Text>
          {d ? (
            <ScrollView className="gap-3 max-h-[480px]">
              {/* Sección de Pie de foto / Descripción solo para remotos */}
              {!isLocalItem ? (
                <View className="py-2 border-b border-neutral-100 dark:border-neutral-800 gap-1.5">
                  <Text className="text-xs font-semibold text-neutral-500 uppercase tracking-wider">
                    {t.viewer.caption}
                  </Text>
                  <View className="flex-row items-center gap-2">
                    <TextInput
                      className="flex-1 bg-neutral-100 dark:bg-neutral-800 rounded-xl px-3 py-2 text-sm text-neutral-900 dark:text-white"
                      placeholder={t.viewer.captionPlaceholder}
                      placeholderTextColor="#737373"
                      value={captionInput}
                      onChangeText={setCaptionInput}
                      maxLength={500}
                    />
                    {captionInput !== (d.caption ?? "") ? (
                      <Button
                        label={t.viewer.saveCaption}
                        size="sm"
                        loading={updateMeta.isPending}
                        onPress={() => updateMeta.mutate({ caption: captionInput.trim() || null })}
                      />
                    ) : null}
                  </View>
                </View>
              ) : null}

              {/* Sección de Etiquetas solo para remotos */}
              {!isLocalItem ? (
                <View className="py-2 border-b border-neutral-100 dark:border-neutral-800 gap-2">
                  <View className="flex-row items-center justify-between">
                    <Text className="text-xs font-semibold text-neutral-500 uppercase tracking-wider">
                      {t.viewer.tags}
                    </Text>
                    <View className="flex-row items-center gap-3">
                      <Pressable
                        onPress={() => autoTagMutation.mutate()}
                        disabled={autoTagMutation.isPending}
                        hitSlop={8}
                        className="flex-row items-center gap-1 active:opacity-70"
                      >
                        <Sparkles size={13} color="#6366f1" />
                        <Text className="text-xs font-medium text-indigo-600 dark:text-indigo-400">
                          {autoTagMutation.isPending ? t.viewer.autoTagging : t.viewer.autoTag}
                        </Text>
                      </Pressable>
                      {!showAddTag ? (
                        <Pressable
                          onPress={() => setShowAddTag(true)}
                          hitSlop={8}
                          className="flex-row items-center gap-1"
                        >
                          <Plus size={14} color="#4f46e5" />
                          <Text className="text-xs font-medium text-accent">{t.viewer.addTag}</Text>
                        </Pressable>
                      ) : null}
                    </View>
                  </View>

                  {showAddTag ? (
                    <View className="flex-row items-center gap-2">
                      <TextInput
                        className="flex-1 bg-neutral-100 dark:bg-neutral-800 rounded-xl px-3 py-1.5 text-xs text-neutral-900 dark:text-white"
                        placeholder={t.viewer.tagPlaceholder}
                        placeholderTextColor="#737373"
                        value={newTagInput}
                        onChangeText={setNewTagInput}
                        autoFocus
                      />
                      <Button
                        label="+"
                        size="sm"
                        loading={updateMeta.isPending}
                        onPress={() => {
                          const trimmed = newTagInput.trim().toLowerCase();
                          if (trimmed && !d.tags.includes(trimmed)) {
                            updateMeta.mutate(
                              { tags: [...d.tags, trimmed] },
                              {
                                onSuccess: () => {
                                  setNewTagInput("");
                                  setShowAddTag(false);
                                },
                              },
                            );
                          } else {
                            setShowAddTag(false);
                          }
                        }}
                      />
                      <Pressable
                        onPress={() => {
                          setShowAddTag(false);
                          setNewTagInput("");
                        }}
                      >
                        <X size={18} color="#737373" />
                      </Pressable>
                    </View>
                  ) : null}

                  <View className="flex-row flex-wrap gap-1.5">
                    {d.tags.length === 0 ? (
                      <Text className="text-xs text-neutral-400">Sin etiquetas</Text>
                    ) : (
                      d.tags.map((tag) => (
                        <View
                          key={tag}
                          className="flex-row items-center gap-1 bg-neutral-100 dark:bg-neutral-800 border border-neutral-200 dark:border-neutral-700 px-2.5 py-1 rounded-lg"
                        >
                          <Text className="text-xs font-medium text-neutral-700 dark:text-neutral-300">
                            #{tag}
                          </Text>
                          <Pressable
                            onPress={() =>
                              updateMeta.mutate({ tags: d.tags.filter((t) => t !== tag) })
                            }
                            hitSlop={6}
                          >
                            <X size={12} color="#737373" />
                          </Pressable>
                        </View>
                      ))
                    )}
                  </View>
                </View>
              ) : null}

              {/* Sección de OCR (texto extraído) solo para fotos remotas */}
              {!isLocalItem && d.mediaType === "photo" ? (
                <View className="py-2 border-b border-neutral-100 dark:border-neutral-800 gap-2">
                  <View className="flex-row items-center justify-between">
                    <Text className="text-xs font-semibold text-neutral-500 uppercase tracking-wider">
                      {t.viewer.ocrTitle}
                    </Text>
                    <Pressable
                      onPress={() => ocrMutation.mutate()}
                      disabled={ocrMutation.isPending}
                      hitSlop={8}
                      className="flex-row items-center gap-1 active:opacity-70"
                    >
                      <ScanText size={13} color="#6366f1" />
                      <Text className="text-xs font-medium text-indigo-600 dark:text-indigo-400">
                        {ocrMutation.isPending
                          ? t.viewer.ocrExtracting
                          : "ocrProcessedAt" in d && d.ocrProcessedAt
                            ? t.viewer.ocrRescan
                            : t.viewer.ocrExtract}
                      </Text>
                    </Pressable>
                  </View>
                  {"ocrText" in d && d.ocrText ? (
                    <View className="bg-neutral-100 dark:bg-neutral-800 rounded-xl p-2.5">
                      <Text
                        selectable
                        className="text-xs text-neutral-800 dark:text-neutral-200 leading-5"
                      >
                        {d.ocrText}
                      </Text>
                    </View>
                  ) : (
                    <Text className="text-xs text-neutral-400">
                      {"ocrProcessedAt" in d && d.ocrProcessedAt
                        ? t.viewer.ocrEmpty
                        : t.viewer.ocrNoneYet}
                    </Text>
                  )}
                </View>
              ) : null}

              <InfoRow label={t.viewer.date} value={formatDateTime(d.takenAt)} />
              {d.fileSize > 0 ? (
                <InfoRow label={t.viewer.size} value={formatBytes(d.fileSize)} />
              ) : null}
              <InfoRow label={t.viewer.dimensions} value={`${d.width} × ${d.height}`} />
              {d.durationMs != null ? (
                <InfoRow label={t.viewer.duration} value={formatDuration(d.durationMs) ?? "—"} />
              ) : null}
              <InfoRow label={t.viewer.type} value={d.mediaType === "video" ? "Video" : "Foto"} />
              <InfoRow label={t.viewer.file} value={`.${d.ext} · ${d.mimeType}`} />
              <InfoRow
                label="Estado"
                value={isLocalItem ? "Sin sincronizar (dispositivo)" : "Sincronizado en la nube"}
              />

              {/* Ficha técnica EXIF / Detalles de la cámara */}
              {d.cameraModel ||
              d.cameraMake ||
              d.fNumber != null ||
              d.focalLength != null ||
              d.iso != null ||
              d.exposureTime ? (
                <View className="py-2.5 px-3.5 my-1 rounded-2xl bg-neutral-100 dark:bg-neutral-800/80 border border-neutral-200/80 dark:border-neutral-700/80 gap-2">
                  <View className="flex-row items-center gap-2">
                    <Camera size={16} color="#6366f1" />
                    <Text className="text-xs font-semibold text-neutral-800 dark:text-neutral-200">
                      {d.cameraMake ? `${d.cameraMake} ` : ""}
                      {d.cameraModel || t.viewer.camera}
                    </Text>
                  </View>
                  {d.lensModel ? (
                    <Text className="text-[11px] text-neutral-500 dark:text-neutral-400">
                      {d.lensModel}
                    </Text>
                  ) : null}
                  <View className="flex-row flex-wrap gap-2 pt-1 border-t border-neutral-200/60 dark:border-neutral-700/60">
                    {d.focalLength != null ? (
                      <View className="bg-white dark:bg-neutral-900 px-2 py-1 rounded-lg border border-neutral-200 dark:border-neutral-700">
                        <Text className="text-[11px] font-medium text-neutral-800 dark:text-neutral-200">
                          {d.focalLength} mm
                        </Text>
                      </View>
                    ) : null}
                    {d.fNumber != null ? (
                      <View className="bg-white dark:bg-neutral-900 px-2 py-1 rounded-lg border border-neutral-200 dark:border-neutral-700">
                        <Text className="text-[11px] font-medium text-neutral-800 dark:text-neutral-200">
                          ƒ/{d.fNumber}
                        </Text>
                      </View>
                    ) : null}
                    {d.exposureTime ? (
                      <View className="bg-white dark:bg-neutral-900 px-2 py-1 rounded-lg border border-neutral-200 dark:border-neutral-700">
                        <Text className="text-[11px] font-medium text-neutral-800 dark:text-neutral-200">
                          {d.exposureTime}
                        </Text>
                      </View>
                    ) : null}
                    {d.iso != null ? (
                      <View className="bg-white dark:bg-neutral-900 px-2 py-1 rounded-lg border border-neutral-200 dark:border-neutral-700">
                        <Text className="text-[11px] font-medium text-neutral-800 dark:text-neutral-200">
                          ISO {d.iso}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                </View>
              ) : null}
              {d.latitude != null && d.longitude != null ? (
                <View className="py-2 border-b border-neutral-100 dark:border-neutral-800 gap-2">
                  <View className="flex-row justify-between items-center">
                    <Text className="text-sm text-neutral-500">{t.viewer.location}</Text>
                    <View className="items-end">
                      {d.locationName ? (
                        <Text className="text-sm font-semibold text-neutral-900 dark:text-white">
                          {d.locationName}
                        </Text>
                      ) : null}
                      <Text className="text-xs text-neutral-400">
                        {d.latitude.toFixed(4)}, {d.longitude.toFixed(4)}
                      </Text>
                    </View>
                  </View>
                  <View className="flex-row gap-2">
                    <Pressable
                      onPress={() => {
                        setShowInfo(false);
                        router.push({
                          pathname: "/map",
                          params: { lat: String(d.latitude), lng: String(d.longitude) },
                        });
                      }}
                      className="flex-1 flex-row items-center justify-center gap-1.5 py-2 px-3 rounded-xl bg-accent/10 border border-accent/20 active:bg-accent/20"
                    >
                      <MapPin size={15} color="#4f46e5" />
                      <Text className="text-xs font-semibold text-accent">
                        {t.viewer.viewOnMap}
                      </Text>
                    </Pressable>
                    <Pressable
                      onPress={() => {
                        const url =
                          Platform.OS === "ios"
                            ? `maps://?q=${d.latitude},${d.longitude}`
                            : `https://www.google.com/maps/search/?api=1&query=${d.latitude},${d.longitude}`;
                        void Linking.openURL(url);
                      }}
                      className="p-2 rounded-xl bg-neutral-100 dark:bg-neutral-800 border border-neutral-200 dark:border-neutral-700 items-center justify-center active:opacity-70"
                      accessibilityLabel={t.viewer.openInMaps}
                    >
                      <ExternalLink size={16} color="#737373" />
                    </Pressable>
                  </View>
                </View>
              ) : null}
              <InfoRow label={t.viewer.uploaded} value={formatDateTime(d.createdAt)} />
              <View className="mt-2">
                <Button
                  label={t.viewer.moveToTrash}
                  variant="danger"
                  onPress={() => {
                    setShowInfo(false);
                    del.mutate(d.id);
                  }}
                />
              </View>
            </ScrollView>
          ) : null}
        </View>
      </Modal>

      <AddToAlbumModal
        visible={addToAlbumOpen}
        mediaIds={[activeId]}
        onClose={() => setAddToAlbumOpen(false)}
      />

      {d && d.mediaType === "photo" ? (
        <PhotoEditorModal
          visible={editorOpen}
          uri={d.originalUrl}
          width={d.width}
          height={d.height}
          onClose={() => setEditorOpen(false)}
          onSaved={() => {
            void qc.invalidateQueries({ queryKey: ["timeline"] });
            void qc.invalidateQueries({ queryKey: ["media", activeId] });
          }}
        />
      ) : null}

      {d ? (
        <ShareMediaModal
          visible={shareOpen}
          onClose={() => setShareOpen(false)}
          media={{
            id: d.id,
            uri:
              (isLocalItem ? localMedia?.originalUrl : undefined) ||
              activeItem?.localUri ||
              detail.data?.originalUrl ||
              (currentOriginalUrl && !currentOriginalUrl.includes("/thumbs/")
                ? currentOriginalUrl
                : undefined) ||
              d.originalUrl,
            thumbUrl: currentThumbUrl || d.thumbUrl,
            thumbhash: currentThumbhash || d.thumbhash,
            mediaType: currentMediaType,
            width: d.width || 1920,
            height: d.height || 1080,
            durationMs: d.durationMs,
            isLocal: isLocalItem,
          }}
        />
      ) : null}
    </SafeAreaView>
  );
}
