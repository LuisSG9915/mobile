/**
 * Acceso real a la biblioteca del dispositivo. Con «Seleccionar fotos» (Android 14+) o acceso
 * limitado (iOS), expo responde `granted: true`: `granted` por sí solo no garantiza ver todo.
 */
export type MediaAccess = "all" | "limited" | "none";

export function mediaAccessOf(perm: { granted: boolean; accessPrivileges?: string }): MediaAccess {
  if (!perm.granted) return "none";
  return perm.accessPrivileges === "limited" ? "limited" : "all";
}
