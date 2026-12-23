/**
 * Convención de fechas de captura: el EXIF no lleva zona horaria, así que `takenAt`
 * guarda la hora de pared como si fuera UTC (ver `parseExifDate` en queue/processor.ts)
 * y todo se agrupa/muestra con `getUTC*`.
 *
 * Las marcas de tiempo del sistema (MediaStore: DATE_TAKEN, DATE_MODIFIED) son epoch
 * real. Para compararlas o mostrarlas junto a las de EXIF hay que pasarlas a hora de
 * pared; si no, en UTC-6 una captura de las 20:00 cae en el día siguiente.
 */
export function toWallClockUtc(epochMs: number): number {
  return epochMs - new Date(epochMs).getTimezoneOffset() * 60_000;
}

/**
 * Inversa de `toWallClockUtc`: convierte una hora de pared codificada como UTC
 * en epoch real local. Recalcula una vez con el epoch resultante para cubrir
 * cambios de horario de verano (DST).
 */
export function fromWallClockUtc(wallMs: number): number {
  const first = wallMs + new Date(wallMs).getTimezoneOffset() * 60_000;
  return wallMs + new Date(first).getTimezoneOffset() * 60_000;
}
