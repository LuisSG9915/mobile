/** Agrupado de caras por persona. Cálculo puro: ni base de datos ni módulo nativo. */

export const VECTOR_SIZE = 128;

/**
 * OpenCV recomienda 0,363 para comparar dos fotos entre sí. Aquí se compara contra la media de una
 * persona, más estable, y equivocarse mezclando a dos personas molesta más que dejarlas separadas.
 */
export const ASSIGN_THRESHOLD = 0.45;
/** Dos grupos de varias caras se unen solos únicamente si se parecen con claridad. */
export const MERGE_THRESHOLD = 0.6;

export type Cluster = {
  id: number;
  /** Suma de los vectores normalizados de sus caras. */
  sum: Float32Array;
  /** `sum` con longitud 1: comparar es solo multiplicar. */
  unit: Float32Array;
  count: number;
};

export function makeCluster(id: number, sum: Float32Array, count: number): Cluster {
  return { id, sum, unit: normalize(sum), count };
}

export function decodeVector(base64: string): Float32Array {
  const raw = atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytesToVector(bytes);
}

export function bytesToVector(bytes: Uint8Array): Float32Array {
  // Copia: SQLite puede devolver una vista sin alinear a 4 bytes.
  return new Float32Array(bytes.slice().buffer);
}

export function vectorToBytes(vector: Float32Array): Uint8Array {
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
}

export function dot(a: Float32Array, b: Float32Array): number {
  let total = 0;
  for (let i = 0; i < VECTOR_SIZE; i++) total += a[i] * b[i];
  return total;
}

function normalize(v: Float32Array): Float32Array {
  const norm = Math.sqrt(dot(v, v));
  return norm > 0 ? v.map((x) => x / norm) : v;
}

/**
 * Persona de cada cara de UNA foto, o null si no se parece a nadie conocido. Dos caras de la misma
 * foto nunca acaban en la misma persona: gana la que más se parece.
 */
export function assignFaces(faces: Float32Array[], clusters: Iterable<Cluster>): (number | null)[] {
  const pairs: { face: number; cluster: number; score: number }[] = [];
  for (const c of clusters) {
    faces.forEach((vector, face) => {
      const score = dot(vector, c.unit);
      if (score >= ASSIGN_THRESHOLD) pairs.push({ face, cluster: c.id, score });
    });
  }
  pairs.sort((a, b) => b.score - a.score);
  const result: (number | null)[] = faces.map(() => null);
  const used = new Set<number>();
  for (const p of pairs) {
    if (result[p.face] !== null || used.has(p.cluster)) continue;
    result[p.face] = p.cluster;
    used.add(p.cluster);
  }
  return result;
}

export function sumVectors(vectors: Iterable<Float32Array>): Float32Array {
  const sum = new Float32Array(VECTOR_SIZE);
  for (const v of vectors) for (let i = 0; i < VECTOR_SIZE; i++) sum[i] += v[i];
  return sum;
}

/** Con menos caras un grupo es demasiado inestable para atraer a otros. */
const MIN_ANCHOR = 3;

/**
 * Parejas de grupos que son la misma persona. El agrupado foto a foto depende del orden y a veces
 * abre dos grupos; esto los une después. `canMerge` veta, por ejemplo, a quienes salen juntos en
 * una foto o tienen nombres distintos. `pause` cede el hilo: con miles de caras sueltas tarda.
 */
export async function findMerges(
  clusters: Cluster[],
  canMerge: (keep: Cluster, drop: Cluster) => boolean,
  pause: () => Promise<void> = async () => {},
): Promise<{ keep: number; drop: number }[]> {
  const pairs: { keep: Cluster; drop: Cluster; score: number }[] = [];
  const order = [...clusters].sort((a, b) => b.count - a.count);
  for (let i = 0; i < order.length && order[i].count >= MIN_ANCHOR; i++) {
    for (let j = i + 1; j < order.length; j++) {
      const score = dot(order[i].unit, order[j].unit);
      // Una cara suelta contra una media es el mismo caso que al asignar.
      const threshold = order[j].count === 1 ? ASSIGN_THRESHOLD : MERGE_THRESHOLD;
      if (score >= threshold) pairs.push({ keep: order[i], drop: order[j], score });
    }
    await pause();
  }
  pairs.sort((x, y) => y.score - x.score);
  const dropped = new Set<number>();
  const grown = new Set<number>();
  const merges: { keep: number; drop: number }[] = [];
  for (const { keep, drop } of pairs) {
    if (dropped.has(keep.id) || dropped.has(drop.id) || grown.has(drop.id)) continue;
    // Un cambio por persona y vuelta: tras unir, su media ya es otra y hay que volver a medir.
    if (grown.has(keep.id) || !canMerge(keep, drop)) continue;
    merges.push({ keep: keep.id, drop: drop.id });
    dropped.add(drop.id);
    grown.add(keep.id);
  }
  return merges;
}
