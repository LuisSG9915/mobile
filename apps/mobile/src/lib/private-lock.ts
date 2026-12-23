import * as LocalAuthentication from "expo-local-authentication";
import { t } from "../i18n/es";

export type UnlockResult = "unlocked" | "cancelled" | "no_device_lock";

/** Pide huella, rostro o el PIN del teléfono. */
export async function unlockPrivateFolder(): Promise<UnlockResult> {
  const level = await LocalAuthentication.getEnrolledLevelAsync();
  // Sin bloqueo de pantalla no hay nada que comprobar: abrirla daría una seguridad falsa.
  if (level === LocalAuthentication.SecurityLevel.NONE) return "no_device_lock";
  const result = await LocalAuthentication.authenticateAsync({
    promptMessage: t.private.unlockPrompt,
    cancelLabel: "Cancelar",
    disableDeviceFallback: false,
  });
  return result.success ? "unlocked" : "cancelled";
}
