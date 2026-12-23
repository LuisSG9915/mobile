import type { ViewerRect } from "./viewer-physics";

export type ViewerOrigin = {
  /** `key` de la celda tocada. */
  key: string;
  /** Posición de la celda en la ventana. */
  rect: ViewerRect;
  source: { uri: string; cacheKey?: string };
};

let origin: ViewerOrigin | null = null;

/** Celda desde la que se abre el visor. Va fuera de la URL: es geometría de un instante. */
export function setViewerOrigin(next: ViewerOrigin | null): void {
  origin = next;
}

/** Devuelve el origen solo si corresponde a la foto que se está abriendo, y lo consume. */
export function takeViewerOrigin(key: string | undefined): ViewerOrigin | null {
  const current = origin;
  origin = null;
  return current && key === current.key ? current : null;
}
