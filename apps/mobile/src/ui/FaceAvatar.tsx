import { Image } from "expo-image";
import { UserRound } from "lucide-react-native";
import { useMemo } from "react";
import { View } from "react-native";
import { getFaceCrop } from "../people/db";

export function FaceAvatar({ faceId, size }: { faceId: number | null; size: number }) {
  const uri = useMemo(() => (faceId === null ? null : getFaceCrop(faceId)), [faceId]);
  return (
    <View
      className="bg-neutral-200 dark:bg-neutral-800 items-center justify-center overflow-hidden"
      style={{ width: size, height: size, borderRadius: size / 2 }}
    >
      {uri ? (
        // Sin caché en disco: el recorte no debe salir de la base protegida.
        <Image source={{ uri }} cachePolicy="memory" style={{ width: size, height: size }} />
      ) : (
        <UserRound size={size * 0.45} color="#a3a3a3" />
      )}
    </View>
  );
}
