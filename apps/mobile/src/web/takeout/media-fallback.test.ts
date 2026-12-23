import { afterEach, describe, expect, it, vi } from "vitest";
import * as thumbMod from "../thumb";
import { makeThumbForTakeout, parseIsobmffBuffer } from "./media-fallback";

function buildIspeBox(width: number, height: number): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(20);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);
  view.setUint32(0, 20, false); // box size
  bytes.set([0x69, 0x73, 0x70, 0x65], 4); // 'ispe'
  view.setUint32(8, 0, false); // version + flags
  view.setUint32(12, width, false);
  view.setUint32(16, height, false);
  return bytes;
}

function buildMvhdBox(timescale: number, duration: number): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(108);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);
  view.setUint32(0, 108, false);
  bytes.set([0x6d, 0x76, 0x68, 0x64], 4); // 'mvhd'
  bytes[8] = 0; // version 0
  view.setUint32(20, timescale, false);
  view.setUint32(24, duration, false);
  return bytes;
}

describe("media-fallback (HEIC/HEVC)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("extrae dimensiones reales desde la caja ISOBMFF ispe de un HEIC", () => {
    const ispe = buildIspeBox(4032, 3024);
    const probe = parseIsobmffBuffer(ispe.buffer);
    expect(probe.width).toBe(4032);
    expect(probe.height).toBe(3024);
  });

  it("extrae duración real desde la caja mvhd de un MP4/MOV", () => {
    const mvhd = buildMvhdBox(1000, 12_500);
    const probe = parseIsobmffBuffer(mvhd.buffer);
    expect(probe.durationMs).toBe(12_500);
  });

  it("usa fallback WebP válido con dimensiones reales cuando el navegador no decodifica HEIC", async () => {
    vi.spyOn(thumbMod, "makeThumb").mockRejectedValue(
      new Error("Este navegador no puede leer el formato del archivo."),
    );

    const heicBytes = buildIspeBox(3024, 4032);
    const file = new File([new Uint8Array(heicBytes)], "IMG_001.HEIC", { type: "image/heic" });

    const result = await makeThumbForTakeout("photo", "heic", file);
    expect(result.isFallback).toBe(true);
    expect(result.blob.type).toBe("image/webp");
    expect(result.bytes).toBeGreaterThan(0);
    expect(result.bytes).toBeLessThanOrEqual(50 * 1024);
    expect(result.width).toBe(3024);
    expect(result.height).toBe(4032);
    expect(result.thumbhash.length).toBeGreaterThan(0);
  });
});
