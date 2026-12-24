import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import * as physics from "./viewer-physics";

const nodeRequire = createRequire(resolve("package.json"));
const file = resolve("src/lib/viewer-physics.ts");

/**
 * Compila el módulo con el plugin de worklets y ejecuta cada función como en el hilo de UI:
 * sin el ámbito del módulo, solo con lo que recibe por `__closure`.
 */
function compileWorklets(): Record<string, (...args: unknown[]) => unknown> {
  const babel = nodeRequire("@babel/core");
  const { code } = babel.transformSync(readFileSync(file, "utf8"), {
    filename: file,
    babelrc: false,
    configFile: false,
    presets: [nodeRequire.resolve("@babel/preset-typescript")],
    plugins: [nodeRequire.resolve("react-native-worklets/plugin")],
  });
  const worklets: Record<string, (...args: unknown[]) => unknown> = {};
  for (const [, literal] of code.matchAll(/code: ("function (?:[^"\\]|\\.)*")/g)) {
    const source = JSON.parse(literal) as string;
    const name = source.match(/^function (\w+)_viewerPhysicsTs\d+/)?.[1];
    if (!name) continue;
    const fn = runInNewContext(`(${source})`);
    worklets[name] = (...args) => fn.apply({ __closure: physics }, args);
  }
  return worklets;
}

describe("viewer-physics en el hilo de UI", () => {
  const worklets = compileWorklets();
  const dims = { viewportWidth: 400, viewportHeight: 800, imageWidth: 4000, imageHeight: 3000 };

  it("el doble toque calcula el zoom sin la escala explícita", () => {
    expect(worklets.computeDoubleTapZoomTarget?.(200, 400, 1, dims)).toMatchObject({
      scale: physics.DOUBLE_TAP_ZOOM_SCALE,
    });
  });

  it("el pellizco limita la escala sin mínimo ni máximo explícitos", () => {
    expect(worklets.rubberBandScale?.(2)).toBe(2);
    expect(worklets.rubberBandScale?.(6)).toBe(5.25);
  });

  it("decide la carga del original sin umbral explícito", () => {
    expect(worklets.shouldLoadFullResolution?.(2)).toBe(true);
  });
});
