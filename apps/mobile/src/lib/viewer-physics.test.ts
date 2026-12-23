import { describe, expect, it } from "vitest";
import {
  clampPanTranslation,
  computeBackdropOpacity,
  computeDoubleTapZoomTarget,
  fittedRect,
  panLimits,
  pinchTranslation,
  rubberBandScale,
  shouldDismissOnVerticalSwipe,
  shouldLoadFullResolution,
} from "./viewer-physics";

const sampleDims = {
  viewportWidth: 400,
  viewportHeight: 800,
  imageWidth: 4000,
  imageHeight: 3000,
};

describe("viewer-physics", () => {
  it("restringe el paneo a (0,0) cuando la escala es 1x", () => {
    expect(clampPanTranslation(120, -80, 1, sampleDims)).toEqual({ x: 0, y: 0 });
  });

  it("limita translateX y translateY según el borde real de la imagen ampliada", () => {
    const clamped = clampPanTranslation(350, 100, 2, sampleDims);
    expect(clamped.x).toBe(200);
    expect(clamped.y).toBe(0);
  });

  it("hace zoom focal hacia la esquina tocada en el primer doble toque y vuelve a 1x en el segundo", () => {
    const zoomIn = computeDoubleTapZoomTarget(50, 400, 1, sampleDims, 2.5);
    expect(zoomIn.scale).toBe(2.5);
    expect(zoomIn.x).toBeGreaterThan(0);

    const zoomOut = computeDoubleTapZoomTarget(50, 400, zoomIn.scale, sampleDims, 2.5);
    expect(zoomOut).toEqual({ scale: 1, x: 0, y: 0 });
  });

  it("solo permite swipe-to-dismiss cuando la imagen no tiene zoom activo", () => {
    expect(shouldDismissOnVerticalSwipe(140, 200, 1)).toBe(true);
    expect(shouldDismissOnVerticalSwipe(50, 1000, 1)).toBe(true);
    expect(shouldDismissOnVerticalSwipe(200, 1200, 2.2)).toBe(false);
  });

  it("activa la carga de resolución original únicamente a partir de 1.5x", () => {
    expect(shouldLoadFullResolution(1.2)).toBe(false);
    expect(shouldLoadFullResolution(1.5)).toBe(true);
    expect(shouldLoadFullResolution(2.5)).toBe(true);
    expect(computeBackdropOpacity(200, 800)).toBeLessThan(1);
  });
});

describe("zoom anclado a los dedos", () => {
  it("el punto pellizcado se queda bajo los dedos", () => {
    // Punto de la imagen bajo el foco inicial: (foco - traslación) / escala.
    const imagePoint = (120 - 30) / 1.5;
    const next = pinchTranslation(30, 1.5, 120, 140, 3);
    expect(next + imagePoint * 3).toBeCloseTo(140);
  });

  it("ofrece resistencia fuera de los límites y no altera el rango normal", () => {
    expect(rubberBandScale(2)).toBe(2);
    expect(rubberBandScale(0.5)).toBeGreaterThan(0.5);
    expect(rubberBandScale(0.5)).toBeLessThan(1);
    expect(rubberBandScale(9)).toBeLessThan(9);
    expect(rubberBandScale(9)).toBeGreaterThan(5);
  });

  it("no deja panear en el eje donde la imagen cabe entera", () => {
    expect(panLimits(2, sampleDims)).toEqual({ x: 200, y: 0 });
  });
});

describe("fittedRect", () => {
  const viewport = { x: 0, y: 50, width: 400, height: 800 };

  it("centra la imagen ajustada en el visor", () => {
    expect(fittedRect(viewport, 4000, 3000)).toEqual({ x: 0, y: 300, width: 400, height: 300 });
  });

  it("sigue a la imagen arrastrada y reducida", () => {
    expect(fittedRect(viewport, 4000, 3000, { tx: 10, ty: 100, scale: 0.5 })).toEqual({
      x: 110,
      y: 475,
      width: 200,
      height: 150,
    });
  });

  it("sin dimensiones usa el visor completo", () => {
    expect(fittedRect(viewport, 0, 0)).toEqual(viewport);
  });
});
