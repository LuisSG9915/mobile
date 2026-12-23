import { describe, expect, it } from "vitest";
import { detectMotionPhoto, findMp4Start } from "./motion-photo";

const enc = (s: string) => new TextEncoder().encode(s);
const jpeg = (xmp = "") => new Uint8Array([0xff, 0xd8, 0xff, 0xe1, ...enc(xmp)]);
const NONE = new Uint8Array(0);

describe("detectMotionPhoto", () => {
  it("lee la longitud del formato actual de Google, con su relleno", () => {
    const xmp =
      'GCamera:MotionPhoto="1" <Container:Item Item:Mime="image/jpeg" Item:Semantic="Primary" Item:Length="0" Item:Padding="0"/>' +
      '<Container:Item Item:Mime="video/mp4" Item:Semantic="MotionPhoto" Item:Length="12345" Item:Padding="5"/>';
    expect(detectMotionPhoto(jpeg(xmp), NONE)).toEqual({ kind: "length", length: 12350 });
  });

  it("lee el formato antiguo MicroVideo", () => {
    expect(
      detectMotionPhoto(jpeg('GCamera:MicroVideo="1" GCamera:MicroVideoOffset="999"'), NONE),
    ).toEqual({ kind: "length", length: 999 });
  });

  it("reconoce Huawei y Samsung por el final del archivo", () => {
    expect(detectMotionPhoto(jpeg(), enc("v2_f31     LIVE_1234567       "))).toEqual({
      kind: "scan",
    });
    expect(detectMotionPhoto(jpeg(), enc("....SEFT"))).toEqual({ kind: "scan" });
  });

  it("ignora fotos normales, MotionPhoto=0 y formatos que no son JPEG", () => {
    expect(detectMotionPhoto(jpeg('GCamera:MotionPhoto="0"'), enc("fin"))).toBeNull();
    expect(detectMotionPhoto(enc('....MotionPhoto="1"'), enc("SEFT"))).toBeNull();
  });
});

describe("findMp4Start", () => {
  it("encuentra la caja ftyp y descarta coincidencias casuales", () => {
    const fake = enc("zzzzftypzzzz");
    const real = [0, 0, 0, 24, ...enc("ftypmp42")];
    expect(findMp4Start(new Uint8Array([...fake, ...real]))).toBe(fake.length);
    expect(findMp4Start(fake)).toBe(-1);
  });
});
