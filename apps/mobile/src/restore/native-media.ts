import { requireOptionalNativeModule } from "expo-modules-core";
import { Platform } from "react-native";

export interface NativeMediaRow {
  id: string;
  contentUri: string;
  data: string | null;
  displayName: string | null;
  relativePath: string | null;
  dateTaken: number | null;
  size: number | null;
  isFavorite: boolean | null;
  description: string | null;
}

interface NativeMediaModule {
  saveRestoredMedia?: (
    fileUri: string,
    displayName: string,
    mimeType: string | null,
    mediaType: string,
    relativePath: string,
    dateTakenMs: number,
    isFavorite: boolean,
    description: string | null,
  ) => Promise<NativeMediaRow>;
  inspectMedia?: (assetId: string, mediaType: string) => Promise<NativeMediaRow | null>;
}

const native =
  Platform.OS === "android"
    ? requireOptionalNativeModule<NativeMediaModule>("UploadForeground")
    : null;

/**
 * Inserta el archivo restaurado directamente en MediaStore (Android 10+) con carpeta de álbum,
 * fecha de captura, favorito y descripción. Devuelve null si la plataforma/build no lo soporta
 * (para que el llamador use el respaldo con expo-media-library).
 */
export async function saveRestoredMedia(
  fileUri: string,
  displayName: string,
  mimeType: string | null,
  mediaType: "photo" | "video",
  relativePath: string,
  dateTakenMs: number,
  isFavorite: boolean,
  description: string | null,
): Promise<NativeMediaRow | null> {
  if (!native?.saveRestoredMedia) return null;
  try {
    return await native.saveRestoredMedia(
      fileUri,
      displayName,
      mimeType,
      mediaType,
      relativePath,
      dateTakenMs,
      isFavorite,
      description,
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes("UNSUPPORTED")) return null;
    throw e;
  }
}

/** Lee los metadatos actuales de una fila en MediaStore por su id numérico. */
export async function inspectMedia(
  assetId: string,
  mediaType: "photo" | "video",
): Promise<NativeMediaRow | null> {
  if (!native?.inspectMedia) return null;
  return native.inspectMedia(assetId, mediaType);
}
