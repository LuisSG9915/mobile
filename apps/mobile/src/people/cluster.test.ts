import { describe, expect, it } from "vitest";
import {
  assignFaces,
  bytesToVector,
  type Cluster,
  decodeVector,
  dot,
  findMerges,
  makeCluster,
  sumVectors,
  VECTOR_SIZE,
  vectorToBytes,
} from "./cluster";

/** Vector unitario en el plano de los ejes 0 y 1: el ángulo fija el parecido. */
function at(degrees: number): Float32Array {
  const v = new Float32Array(VECTOR_SIZE);
  v[0] = Math.cos((degrees * Math.PI) / 180);
  v[1] = Math.sin((degrees * Math.PI) / 180);
  return v;
}
const cluster = (id: number, degrees: number, count = 1): Cluster =>
  makeCluster(id, sumVectors(Array.from({ length: count }, () => at(degrees))), count);

describe("agrupado de caras", () => {
  it("el vector sobrevive a base64 y a SQLite, aunque el blob llegue desalineado", () => {
    const v = at(33);
    const b64 = btoa(String.fromCharCode(...vectorToBytes(v)));
    expect(decodeVector(b64)).toEqual(v);
    const shifted = new Uint8Array(VECTOR_SIZE * 4 + 1);
    shifted.set(vectorToBytes(v), 1);
    expect(bytesToVector(shifted.subarray(1))).toEqual(v);
  });

  it("el parecido no depende de cuántas caras tenga la persona", () => {
    expect(dot(at(0), cluster(1, 60, 50).unit)).toBeCloseTo(0.5, 4);
  });

  it("asigna a la persona más parecida y deja sin asignar a quien no se parece", () => {
    expect(assignFaces([at(5), at(200)], [cluster(1, 0), cluster(2, 40)])).toEqual([1, null]);
  });

  it("dos caras de la misma foto no van a la misma persona", () => {
    expect(assignFaces([at(20), at(3)], [cluster(1, 0)])).toEqual([null, 1]);
  });

  it("une grupos parecidos en el que más caras tiene y respeta el veto", async () => {
    const groups = [cluster(1, 0, 2), cluster(2, 10, 9), cluster(3, 180, 4)];
    expect(await findMerges(groups, () => true)).toEqual([{ keep: 2, drop: 1 }]);
    expect(await findMerges(groups, () => false)).toEqual([]);
  });

  it("recoge caras sueltas con el umbral de asignar y no une dos sueltas entre sí", async () => {
    expect(await findMerges([cluster(1, 0, 3), cluster(2, 58, 1)], () => true)).toHaveLength(1);
    expect(await findMerges([cluster(1, 0, 3), cluster(2, 58, 2)], () => true)).toEqual([]);
    expect(await findMerges([cluster(1, 0, 1), cluster(2, 1, 1)], () => true)).toEqual([]);
  });

  it("no encadena uniones en la misma vuelta", async () => {
    const groups = [cluster(1, 0, 5), cluster(2, 10, 4), cluster(3, 25, 3)];
    expect(await findMerges(groups, () => true)).toEqual([{ keep: 1, drop: 2 }]);
  });
});
