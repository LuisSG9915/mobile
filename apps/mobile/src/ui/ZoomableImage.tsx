import { Image } from "expo-image";
import { useCallback, useEffect, useMemo, useState } from "react";
import { StyleSheet, useWindowDimensions, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  runOnJS,
  type SharedValue,
  useAnimatedStyle,
  useSharedValue,
  withDecay,
  withTiming,
} from "react-native-reanimated";
import { thumbhashPlaceholder } from "../lib/thumbhash-placeholder";
import {
  clampPanTranslation,
  computeDoubleTapZoomTarget,
  HIGH_RES_ZOOM_THRESHOLD,
  MAX_ZOOM_SCALE,
  MIN_ZOOM_SCALE,
  panLimits,
  pinchTranslation,
  rubberBandScale,
  type ViewerDimensions,
} from "../lib/viewer-physics";
import { type DismissFrame, useSwipeDismiss } from "./use-swipe-dismiss";

const SETTLE = { duration: 200 };
/** Sin límite, un arrastre corto también cuenta como toque y oculta las barras del visor. */
const TAP_MAX_DISTANCE = 12;

export function ZoomableImage({
  uri,
  previewUri,
  originalUri,
  thumbhash,
  thumbUri,
  thumbCacheKey,
  imageWidth = 0,
  imageHeight = 0,
  active,
  onDismiss,
  onSingleTap,
  onZoomChange,
  backdropOpacity,
}: {
  uri: string;
  previewUri?: string | null;
  originalUri?: string | null;
  thumbhash: string;
  /** Miniatura ya cacheada por la cuadrícula: se ve al instante mientras llega la foto. */
  thumbUri?: string | null;
  thumbCacheKey?: string;
  imageWidth?: number;
  imageHeight?: number;
  active: boolean;
  onDismiss?: (frame: DismissFrame) => void;
  onSingleTap?: () => void;
  onZoomChange?: (zoomed: boolean) => void;
  backdropOpacity?: SharedValue<number>;
}) {
  const window = useWindowDimensions();
  const scale = useSharedValue(1);
  const tx = useSharedValue(0);
  const ty = useSharedValue(0);
  // Estado al empezar cada gesto; el foco es relativo al centro del visor.
  const start = useSharedValue({ scale: 1, tx: 0, ty: 0, focalX: 0, focalY: 0 });
  const dims = useSharedValue<ViewerDimensions>({
    viewportWidth: window.width,
    viewportHeight: window.height,
    imageWidth: imageWidth || window.width,
    imageHeight: imageHeight || window.height,
  });
  const zoomState = useSharedValue(false);
  const [isZoomed, setIsZoomed] = useState(false);
  const [deepZoom, setDeepZoom] = useState(false);

  const notifyZoom = useCallback(
    (zoomed: boolean) => {
      setIsZoomed(zoomed);
      onZoomChange?.(zoomed);
    },
    [onZoomChange],
  );
  const enableDeepZoom = useCallback(() => setDeepZoom(true), []);

  useEffect(() => {
    if (active) return;
    cancelAnimation(tx);
    cancelAnimation(ty);
    scale.value = 1;
    tx.value = 0;
    ty.value = 0;
    zoomState.value = false;
    setDeepZoom(false);
    setIsZoomed(false);
  }, [active, scale, tx, ty, zoomState]);

  const { gesture: dismissPan, style: dismissStyle } = useSwipeDismiss({
    height: window.height,
    enabled: active && !isZoomed,
    onDismiss,
    backdropOpacity,
  });

  const zoomGestures = useMemo(() => {
    const syncZoom = (next: number) => {
      "worklet";
      const zoomed = next > 1.01;
      if (zoomState.value !== zoomed) {
        zoomState.value = zoomed;
        runOnJS(notifyZoom)(zoomed);
      }
      if (next >= HIGH_RES_ZOOM_THRESHOLD) runOnJS(enableDeepZoom)();
    };

    const pinch = Gesture.Pinch()
      .enabled(active)
      .onStart((e) => {
        cancelAnimation(tx);
        cancelAnimation(ty);
        start.value = {
          scale: scale.value,
          tx: tx.value,
          ty: ty.value,
          focalX: e.focalX - dims.value.viewportWidth / 2,
          focalY: e.focalY - dims.value.viewportHeight / 2,
        };
      })
      .onUpdate((e) => {
        // Al levantar un dedo el foco salta al que queda: se ignora ese último evento.
        if (e.numberOfPointers < 2) return;
        const s = start.value;
        const next = rubberBandScale(s.scale * e.scale);
        const focalX = e.focalX - dims.value.viewportWidth / 2;
        const focalY = e.focalY - dims.value.viewportHeight / 2;
        scale.value = next;
        tx.value = pinchTranslation(s.tx, s.scale, s.focalX, focalX, next);
        ty.value = pinchTranslation(s.ty, s.scale, s.focalY, focalY, next);
        syncZoom(next);
      })
      .onEnd(() => {
        const target = Math.max(MIN_ZOOM_SCALE, Math.min(MAX_ZOOM_SCALE, scale.value));
        // Conserva el centro visible al corregir la escala y vuelve dentro de los bordes.
        const ratio = target / scale.value;
        const pan = clampPanTranslation(tx.value * ratio, ty.value * ratio, target, dims.value);
        scale.value = withTiming(target, SETTLE);
        tx.value = withTiming(pan.x, SETTLE);
        ty.value = withTiming(pan.y, SETTLE);
        syncZoom(target);
      });

    const pan = Gesture.Pan()
      .enabled(active && isZoomed)
      .maxPointers(1)
      .onStart(() => {
        cancelAnimation(tx);
        cancelAnimation(ty);
        start.value = { ...start.value, tx: tx.value, ty: ty.value };
      })
      .onUpdate((e) => {
        const next = clampPanTranslation(
          start.value.tx + e.translationX,
          start.value.ty + e.translationY,
          scale.value,
          dims.value,
        );
        tx.value = next.x;
        ty.value = next.y;
      })
      .onEnd((e) => {
        const limit = panLimits(scale.value, dims.value);
        tx.value = withDecay({ velocity: e.velocityX, clamp: [-limit.x, limit.x] });
        ty.value = withDecay({ velocity: e.velocityY, clamp: [-limit.y, limit.y] });
      });

    // El doble toque solo hace zoom; marcar favorita es cosa del botón del corazón.
    const doubleTap = Gesture.Tap()
      .enabled(active)
      .numberOfTaps(2)
      .maxDistance(TAP_MAX_DISTANCE)
      .onEnd((e) => {
        const target = computeDoubleTapZoomTarget(e.x, e.y, scale.value, dims.value);
        cancelAnimation(tx);
        cancelAnimation(ty);
        scale.value = withTiming(target.scale, SETTLE);
        tx.value = withTiming(target.x, SETTLE);
        ty.value = withTiming(target.y, SETTLE);
        syncZoom(target.scale);
      });
    const singleTap = Gesture.Tap()
      .numberOfTaps(1)
      .maxDistance(TAP_MAX_DISTANCE)
      .onEnd(() => {
        if (onSingleTap) runOnJS(onSingleTap)();
      });

    return { pinch, pan, taps: Gesture.Exclusive(doubleTap, singleTap) };
  }, [
    active,
    isZoomed,
    onSingleTap,
    notifyZoom,
    enableDeepZoom,
    scale,
    tx,
    ty,
    start,
    dims,
    zoomState,
  ]);

  const zoomStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: tx.value }, { translateY: ty.value }, { scale: scale.value }],
  }));

  const activeImageUri = (deepZoom && originalUri) || uri || previewUri || originalUri;

  // El detector va en una vista fija: sobre la vista transformada, las coordenadas del foco
  // cambiarían con el propio zoom y la imagen temblaría.
  return (
    <GestureDetector
      gesture={Gesture.Simultaneous(
        zoomGestures.pinch,
        zoomGestures.pan,
        dismissPan,
        zoomGestures.taps,
      )}
    >
      <View
        style={styles.fill}
        collapsable={false}
        onLayout={(e) => {
          const { width, height } = e.nativeEvent.layout;
          dims.value = { ...dims.value, viewportWidth: width, viewportHeight: height };
        }}
      >
        <Animated.View style={[styles.fill, dismissStyle]}>
          <Animated.View style={[styles.fill, zoomStyle]}>
            <Image
              source={activeImageUri ? { uri: activeImageUri } : undefined}
              placeholder={
                thumbUri
                  ? { uri: thumbUri, cacheKey: thumbCacheKey }
                  : thumbhashPlaceholder(thumbhash)
              }
              placeholderContentFit="contain"
              contentFit="contain"
              style={styles.fill}
              transition={150}
              onLoad={(e) => {
                // La orientación EXIF puede invertir las medidas del catálogo: manda lo decodificado.
                const { width, height } = e.source;
                if (width > 0 && height > 0) {
                  dims.value = { ...dims.value, imageWidth: width, imageHeight: height };
                }
              }}
            />
          </Animated.View>
        </Animated.View>
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({ fill: { flex: 1 } });
