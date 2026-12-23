export type UnlockResult = "unlocked" | "cancelled" | "no_device_lock";

// El navegador no ofrece el bloqueo del dispositivo: la carpeta privada solo se abre en el móvil.
export async function unlockPrivateFolder(): Promise<UnlockResult> {
  return "no_device_lock";
}
