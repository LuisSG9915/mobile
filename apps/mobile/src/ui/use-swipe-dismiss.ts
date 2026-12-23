import { useMemo } from "react";
import { Gesture } from "react-native-gesture-handler";
import {
  runOnJS,
  type SharedValue,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { computeSwipeDismissFrame, shouldTriggerSwipeDismiss } from "../lib/viewer-physics";

/** Posición de la imagen al soltar: la animación de cierre continúa desde ahí. */
export type DismissFrame = { tx: number; ty: number; scale: number };

/** Arrastrar hacia abajo para cerrar. Lo comparten fotos y videos. */
export function useSwipeDismiss({
  height,
  enabled,
  onDismiss,
  backdropOpacity,
}: {
  height: number;
  enabled: boolean;
  onDismiss?: (frame: DismissFrame) => void;
  backdropOpacity?: SharedValue<number>;
}) {
  const tx = useSharedValue(0);
  const ty = useSharedValue(0);
  const scale = useSharedValue(1);
  const borderRadius = useSharedValue(0);

  const gesture = useMemo(
    () =>
      Gesture.Pan()
        .enabled(enabled && Boolean(onDismiss))
        .maxPointers(1)
        // Solo hacia abajo: el gesto horizontal es del carrusel.
        .activeOffsetY(14)
        .failOffsetY(-14)
        .failOffsetX([-14, 14])
        .onUpdate((e) => {
          const frame = computeSwipeDismissFrame(e.translationX, e.translationY, height);
          tx.value = frame.tx;
          ty.value = frame.ty;
          scale.value = frame.scale;
          borderRadius.value = frame.borderRadius;
          if (backdropOpacity) backdropOpacity.value = frame.backdropOpacity;
        })
        .onEnd((e) => {
          if (onDismiss && shouldTriggerSwipeDismiss(e.translationY, e.velocityY)) {
            runOnJS(onDismiss)({ tx: tx.value, ty: ty.value, scale: scale.value });
            return;
          }
          const spring = { damping: 22, stiffness: 240, velocity: e.velocityY };
          tx.value = withSpring(0, { damping: 22, stiffness: 240 });
          ty.value = withSpring(0, spring);
          scale.value = withSpring(1, { damping: 22, stiffness: 240 });
          borderRadius.value = withTiming(0, { duration: 150 });
          if (backdropOpacity) backdropOpacity.value = withTiming(1, { duration: 150 });
        }),
    [enabled, onDismiss, height, tx, ty, scale, borderRadius, backdropOpacity],
  );

  const style = useAnimatedStyle(() => ({
    transform: [{ translateX: tx.value }, { translateY: ty.value }, { scale: scale.value }],
    borderRadius: borderRadius.value,
    overflow: "hidden",
  }));

  return { gesture, style };
}
