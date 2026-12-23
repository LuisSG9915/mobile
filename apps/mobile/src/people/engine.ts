import { requireOptionalNativeModule } from "expo-modules-core";
import { Platform } from "react-native";
import type { PhotoAnalysis } from "./types";

type FaceEngineNativeModule = {
  /** Carpeta privada que Android nunca incluye en sus copias de seguridad. */
  databaseDirectory(): string;
  analyze(uri: string): Promise<PhotoAnalysis>;
  release(): Promise<void>;
};

/** null en web, iOS y binarios anteriores a Personas. */
export const faceEngine =
  Platform.OS === "android"
    ? requireOptionalNativeModule<FaceEngineNativeModule>("FaceEngine")
    : null;
