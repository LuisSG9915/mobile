export type PhotoInput = {
  assetId: string;
  uri: string;
  albumId: string | null;
  /** ms epoch de la última modificación del archivo; si cambia, se analiza de nuevo. */
  modified: number;
  takenAt: number;
};

export type AnalyzedFace = {
  /** Caja en fracciones 0..1 de la foto ya girada. */
  x: number;
  y: number;
  width: number;
  height: number;
  score: number;
  /** 128 floats little-endian en base64. */
  vector: string;
  /** Recorte JPEG en base64 para el avatar. */
  crop: string;
};

export type PhotoAnalysis = { width: number; height: number; faces: AnalyzedFace[] };

export type PhotoState = {
  modified: number;
  uri: string;
  albumId: string | null;
  done: boolean;
  attempts: number;
};

export type Person = { id: number; name: string | null; hidden: boolean };

/** Una cara asignada, con lo justo para listar personas y sus fotos. */
export type FaceRow = {
  personId: number;
  faceId: number;
  assetId: string;
  albumId: string | null;
  uri: string;
  takenAt: number;
  width: number;
  height: number;
  /** Cuanto mayor, mejor sirve de retrato: nitidez de la detección por tamaño de la cara. */
  quality: number;
};
