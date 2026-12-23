import type { MediaAccess } from "../lib/media-access";

export async function getMediaAccess(): Promise<MediaAccess> {
  return "all";
}

// En web no existe la biblioteca de medios del SO; la subida es manual.
export async function requestMediaPermissions(): Promise<{ granted: boolean }> {
  return { granted: true };
}

// Tampoco hay foreground service ni notificación persistente que pedir.
export async function requestNotificationPermission(): Promise<boolean> {
  return true;
}
