import { rgbaToThumbHash, thumbHashToRGBA } from "thumbhash";
import { describe, expect, it } from "vitest";
import {
  BROKEN_FALLBACK_THUMBHASH,
  NEUTRAL_THUMBHASH,
  thumbhashPlaceholder,
} from "./thumbhash-placeholder";

const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const decode = (b64: string) => thumbHashToRGBA(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));

describe("thumbhashPlaceholder", () => {
  it("descarta el relleno 1×1 que se veía como un patrón", () => {
    const old = encode(rgbaToThumbHash(1, 1, new Uint8Array([128, 128, 128, 255])));
    expect(old).toBe(BROKEN_FALLBACK_THUMBHASH);
    expect(thumbhashPlaceholder(old)).toBeUndefined();
    expect(thumbhashPlaceholder("")).toBeUndefined();
    expect(thumbhashPlaceholder("abc")).toEqual({ thumbhash: "abc" });
  });

  it("el relleno nuevo se decodifica como un gris uniforme", () => {
    const { rgba } = decode(NEUTRAL_THUMBHASH);
    const reds = Array.from(rgba).filter((_, i) => i % 4 === 0);
    expect(Math.max(...reds) - Math.min(...reds)).toBeLessThan(8);
  });
});
