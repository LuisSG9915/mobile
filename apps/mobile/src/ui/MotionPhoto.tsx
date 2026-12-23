import { useVideoPlayer, VideoView } from "expo-video";
import { CirclePlay } from "lucide-react-native";
import { useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { t } from "../i18n/es";
import { loadMotionVideo } from "../lib/motion-photo-source";

/** Espera antes de analizar: al pasar fotos rápido no se lee ni se descarga nada. */
const SETTLE_MS = 500;

/** Botón y reproductor del video incrustado en una foto en movimiento. No pinta nada si no lo hay. */
export function MotionPhoto({
  photoKey,
  localUri,
  remoteUrl,
  active,
}: {
  photoKey: string;
  localUri: string | null;
  remoteUrl: string | null;
  active: boolean;
}) {
  const [videoUri, setVideoUri] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: la URL prefirmada rueda sin que cambie la foto
  useEffect(() => {
    setPlaying(false);
    if (!active || videoUri) return;
    let disposed = false;
    const timer = setTimeout(() => {
      loadMotionVideo({ key: photoKey, localUri, remoteUrl })
        .then((uri) => {
          if (!disposed) setVideoUri(uri);
        })
        // Sin red o archivo ilegible: la foto se ve igual, solo sin movimiento.
        .catch(() => {});
    }, SETTLE_MS);
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [active, photoKey, localUri, Boolean(remoteUrl)]);

  if (!active || !videoUri) return null;
  return (
    <>
      {playing ? <MotionPlayer uri={videoUri} onEnd={() => setPlaying(false)} /> : null}
      <Pressable
        onPress={() => setPlaying((p) => !p)}
        accessibilityRole="button"
        accessibilityLabel={playing ? t.viewer.motionStop : t.viewer.motionPlay}
        hitSlop={8}
        className="absolute top-2 left-4 flex-row items-center gap-1.5 bg-black/60 border border-white/15 rounded-full px-3 py-1.5"
      >
        <CirclePlay size={14} color="#fff" />
        <Text className="text-white text-xs font-medium">{t.viewer.motion}</Text>
      </Pressable>
    </>
  );
}

function MotionPlayer({ uri, onEnd }: { uri: string; onEnd: () => void }) {
  const player = useVideoPlayer(uri, (p) => {
    p.loop = false;
    p.muted = true;
    p.play();
  });
  useEffect(() => {
    const ended = player.addListener("playToEnd", onEnd);
    const failed = player.addListener("statusChange", ({ status }) => {
      if (status === "error") onEnd();
    });
    return () => {
      ended.remove();
      failed.remove();
    };
  }, [player, onEnd]);
  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      <VideoView player={player} style={{ flex: 1 }} contentFit="contain" nativeControls={false} />
    </View>
  );
}
