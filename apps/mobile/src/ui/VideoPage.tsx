import type { ReactNode } from "react";
import { Platform, useWindowDimensions } from "react-native";
import { GestureDetector } from "react-native-gesture-handler";
import Animated, { type SharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { videoSources } from "../lib/video-source";
import { NativeVideoPlayer } from "./NativeVideoPlayer";
import { type DismissFrame, useSwipeDismiss } from "./use-swipe-dismiss";
import { WebVideoPlayer } from "./WebVideoPlayer";

export function VideoPage({
  uri,
  previewUri,
  onDownload,
  isActive = true,
  onDismiss,
  backdropOpacity,
}: {
  uri: string;
  previewUri?: string | null;
  onDownload?: () => void;
  isActive?: boolean;
  onDismiss?: (frame: DismissFrame) => void;
  backdropOpacity?: SharedValue<number>;
}) {
  const { primary: primaryUri, fallback: fallbackUri } = videoSources(uri, previewUri);

  if (Platform.OS === "web") {
    return <WebVideoPlayer uri={primaryUri} fallbackUri={fallbackUri} onDownload={onDownload} />;
  }
  if (!isActive) return null;
  return (
    <DismissableVideo onDismiss={onDismiss} backdropOpacity={backdropOpacity}>
      <NativeVideoPlayer uri={primaryUri} fallbackUri={fallbackUri} />
    </DismissableVideo>
  );
}

/** Alto de la barra de acciones: los controles nativos del reproductor quedan por encima. */
export const DOCK_CLEARANCE = 104;

function DismissableVideo({
  children,
  onDismiss,
  backdropOpacity,
}: {
  children: ReactNode;
  onDismiss?: (frame: DismissFrame) => void;
  backdropOpacity?: SharedValue<number>;
}) {
  const { height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const { gesture, style } = useSwipeDismiss({
    height,
    enabled: true,
    onDismiss,
    backdropOpacity,
  });
  return (
    <GestureDetector gesture={gesture}>
      <Animated.View
        style={[{ flex: 1, paddingBottom: Math.max(insets.bottom, 16) + DOCK_CLEARANCE }, style]}
      >
        {children}
      </Animated.View>
    </GestureDetector>
  );
}
