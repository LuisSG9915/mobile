/**
 * Hash de relleno que se guardó cuando no se pudo calcular el real: salía de una imagen de 1×1 y se
 * decodifica como un patrón en blanco y negro. Ya hay filas con él en el servidor.
 */
export const BROKEN_FALLBACK_THUMBHASH = "IAhCBwAI9wiIh4hwj3CI+AiIAAAAAAAA";

/** Gris uniforme para cuando el hash real no se puede calcular (el API exige uno). */
export const NEUTRAL_THUMBHASH = "IAgCBwBbaYmId4eId4iIR3h/BwAAAAAA";

/** `placeholder` para expo-image, o undefined si el hash no representa la imagen. */
export function thumbhashPlaceholder(
  hash: string | null | undefined,
): { thumbhash: string } | undefined {
  return hash && hash !== BROKEN_FALLBACK_THUMBHASH ? { thumbhash: hash } : undefined;
}
