import { downloadZip } from "client-zip";
import { describe, expect, it } from "vitest";
import { readZipEntries } from "./zip-reader";

describe("readZipEntries (ZIP/ZIP64)", () => {
  it("lee entradas de un ZIP real (STORE), conserva rutas UTF-8 y omite __MACOSX", async () => {
    const zipBlob = await downloadZip([
      {
        name: "Takeout/Google Photos/Vacaciones/niño_playa.jpg",
        input: new TextEncoder().encode("fake-jpeg-bytes"),
      },
      {
        name: "Takeout/Google Photos/Vacaciones/niño_playa.jpg.json",
        input: JSON.stringify({ title: "niño_playa.jpg", favorited: true }),
      },
      {
        name: "__MACOSX/Takeout/._niño_playa.jpg",
        input: "junk",
      },
    ]).blob();

    const entries = await readZipEntries(zipBlob);
    expect(entries).toHaveLength(2);
    expect(entries.map((e) => e.path)).toEqual([
      "Takeout/Google Photos/Vacaciones/niño_playa.jpg",
      "Takeout/Google Photos/Vacaciones/niño_playa.jpg.json",
    ]);

    const photoFile = await entries[0].getFile();
    expect(photoFile.name).toBe("niño_playa.jpg");
    expect(await photoFile.text()).toBe("fake-jpeg-bytes");

    const jsonText = await entries[1].getText();
    expect(JSON.parse(jsonText)).toEqual({ title: "niño_playa.jpg", favorited: true });
  });

  it("rechaza blobs que no son un ZIP válido", async () => {
    const invalid = new Blob(["not a zip file at all, just plain text"], {
      type: "application/zip",
    });
    await expect(readZipEntries(invalid)).rejects.toThrow(/cabecera central/i);
  });
});
