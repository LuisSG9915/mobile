import { describe, expect, it } from "vitest";
import type { SourceEntry } from "./entries";
import { parseTakeoutEntries, parseTakeoutSidecarJson } from "./parser";

function makeEntry(path: string, content: string | Uint8Array = "bytes"): SourceEntry {
  const name = path.split("/").pop() ?? path;
  const blob =
    typeof content === "string" ? new Blob([content]) : new Blob([new Uint8Array(content)]);
  return {
    path,
    name,
    size: blob.size,
    lastModified: 1_700_000_000_000,
    getFile: async () => new File([blob], name, { lastModified: 1_700_000_000_000 }),
    getText: async () => blob.text(),
  };
}

describe("parseTakeoutSidecarJson", () => {
  it("extrae photoTakenTime, description, favorited y GPS válido", () => {
    const meta = parseTakeoutSidecarJson(
      JSON.stringify({
        title: "IMG_100.HEIC",
        description: "  Atardecer en Oaxaca  ",
        photoTakenTime: { timestamp: "1689990000" },
        creationTime: { timestamp: "1690000000" },
        geoData: { latitude: 17.0732, longitude: -96.7266 },
        favorited: true,
      }),
    );

    expect(meta).toEqual({
      takenAt: 1_689_990_000_000,
      caption: "Atardecer en Oaxaca",
      isFavorite: true,
      latitude: 17.0732,
      longitude: -96.7266,
      trashed: false,
      title: "IMG_100.HEIC",
    });
  });

  it("filtra coordenadas 0,0 y usa geoDataExif como respaldo", () => {
    const meta = parseTakeoutSidecarJson(
      JSON.stringify({
        creationTime: { timestamp: "1690000000" },
        geoData: { latitude: 0.0, longitude: 0.0 },
        geoDataExif: { latitude: 19.4326, longitude: -99.1332 },
      }),
    );

    expect(meta?.takenAt).toBe(1_690_000_000_000);
    expect(meta?.latitude).toBe(19.4326);
    expect(meta?.longitude).toBe(-99.1332);
  });
});

describe("parseTakeoutEntries", () => {
  it("empareja sidecars clásicos, supplemental-metadata, duplicados (1), editados y Live/Motion Photos", async () => {
    const entries: SourceEntry[] = [
      // 1. Carpeta anual (NO es álbum) + sidecar clásico + Live Photo companion MOV
      makeEntry("Takeout/Google Photos/Photos from 2024/IMG_001.HEIC"),
      makeEntry("Takeout/Google Photos/Photos from 2024/IMG_001.MOV"),
      makeEntry(
        "Takeout/Google Photos/Photos from 2024/IMG_001.HEIC.json",
        JSON.stringify({
          title: "IMG_001.HEIC",
          photoTakenTime: { timestamp: "1704067200" },
          favorited: true,
          description: "Año nuevo",
        }),
      ),
      // 2. Álbum real con metadata.json + formato supplemental-metadata.json
      makeEntry(
        "Takeout/Google Photos/Viaje_Oaxaca/metadata.json",
        JSON.stringify({ title: "Viaje: Oaxaca 2024" }),
      ),
      makeEntry("Takeout/Google Photos/Viaje_Oaxaca/PXL_001.MP.jpg"),
      makeEntry(
        "Takeout/Google Photos/Viaje_Oaxaca/PXL_001.MP.jpg.supplemental-metadata.json",
        JSON.stringify({
          title: "PXL_001.MP.jpg",
          photoTakenTime: { timestamp: "1705000000" },
          description: "Monte Albán",
        }),
      ),
      // 3. Duplicado numerado IMG_002(1).jpg -> IMG_002.jpg(1).json
      makeEntry("Takeout/Google Photos/Fotos de 2023/IMG_002(1).jpg"),
      makeEntry(
        "Takeout/Google Photos/Fotos de 2023/IMG_002.jpg(1).json",
        JSON.stringify({ photoTakenTime: { timestamp: "1680000000" } }),
      ),
      // 4. Foto editada IMG_003-edited.jpg -> IMG_003.jpg.json
      makeEntry("Takeout/Google Photos/Fotos de 2023/IMG_003-edited.jpg"),
      makeEntry(
        "Takeout/Google Photos/Fotos de 2023/IMG_003.jpg.json",
        JSON.stringify({ photoTakenTime: { timestamp: "1681000000" }, description: "Editada" }),
      ),
      // 5. Elementos en papelera (carpeta Trash y flag trashed:true) -> omitidos
      makeEntry("Takeout/Google Photos/Trash/deleted.jpg"),
      makeEntry("Takeout/Google Photos/Fotos de 2023/trashed.jpg"),
      makeEntry(
        "Takeout/Google Photos/Fotos de 2023/trashed.jpg.json",
        JSON.stringify({ trashed: true }),
      ),
    ];

    const res = await parseTakeoutEntries(entries);

    expect(res.items).toHaveLength(5);
    expect(res.matchedSidecars).toBe(5);
    expect(res.albums).toEqual(["Viaje: Oaxaca 2024"]);
    expect(res.heicCount).toBe(1);
    expect(res.liveOrMotionCount).toBe(2); // IMG_001.MOV (Live companion) + PXL_001.MP.jpg (Motion Photo)
    expect(res.skippedTrashed).toBe(2);

    const heic = res.items.find((i) => i.name === "IMG_001.HEIC");
    expect(heic?.albumTitle).toBeNull();
    expect(heic?.metadata?.isFavorite).toBe(true);
    expect(heic?.metadata?.caption).toBe("Año nuevo");

    const liveMov = res.items.find((i) => i.name === "IMG_001.MOV");
    expect(liveMov?.isLiveOrMotion).toBe(true);
    expect(liveMov?.metadata?.takenAt).toBe(1_704_067_200_000);

    const motion = res.items.find((i) => i.name === "PXL_001.MP.jpg");
    expect(motion?.albumTitle).toBe("Viaje: Oaxaca 2024");
    expect(motion?.isLiveOrMotion).toBe(true);
    expect(motion?.metadata?.caption).toBe("Monte Albán");

    const dup = res.items.find((i) => i.name === "IMG_002(1).jpg");
    expect(dup?.metadata?.takenAt).toBe(1_680_000_000_000);

    const edited = res.items.find((i) => i.name === "IMG_003-edited.jpg");
    expect(edited?.metadata?.caption).toBe("Editada");
  });
});
