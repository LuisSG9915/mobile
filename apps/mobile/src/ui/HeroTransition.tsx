import { Image } from "expo-image";
import { useEffect } from "react";
import { StyleSheet } from "react-native";
import Animated, {
  Easing,
  interpolate,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import type { ViewerRect } from "../lib/viewer-physics";

/**
 * Miniatura que viaja entre la celda y el visor. Interpola tamaño (no escala) para que el recorte
 * cuadrado de la celda se abra hasta la foto completa sin deformarse.
 */
export function HeroTransition({
  source,
  from,
  to,
  onDone,
}: {
  source: { uri: string; cacheKey?: string };
  from: ViewerRect;
  /** null mientras el visor aún no conoce su tamaño: la miniatura espera en su celda. */
  to: ViewerRect | null;
  onDone: () => void;
}) {
  const progress = useSharedValue(0);
  const target = to ?? from;
  const ready = to !== null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: se anima una sola vez, al conocer el destino
  useEffect(() => {
    if (!ready) return;
    progress.value = withTiming(
      1,
      { duration: 240, easing: Easing.out(Easing.cubic) },
      (finished) => {
        if (finished) runOnJS(onDone)();
      },
    );
  }, [ready]);

  const style = useAnimatedStyle(() => ({
    left: interpolate(progress.value, [0, 1], [from.x, target.x]),
    top: interpolate(progress.value, [0, 1], [from.y, target.y]),
    width: interpolate(progress.value, [0, 1], [from.width, target.width]),
    height: interpolate(progress.value, [0, 1], [from.height, target.height]),
  }));

  return (
    <Animated.View pointerEvents="none" style={[styles.hero, style]}>
      <Image source={source} contentFit="cover" style={styles.fill} cachePolicy="memory-disk" />
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  hero: { position: "absolute", overflow: "hidden", zIndex: 40 },
  fill: { flex: 1 },
});
