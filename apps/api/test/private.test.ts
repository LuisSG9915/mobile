import { env, SELF } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { getDb } from "../src/db/client";
import { albumMedia, media } from "../src/db/schema";
import { authed, createUser, j, sha } from "./helpers";

async function seed(userId: string, over: Partial<typeof media.$inferInsert> = {}) {
  const id = crypto.randomUUID();
  const s = sha(id.replaceAll("-", ""));
  const now = Date.now();
  await getDb(env.DB)
    .insert(media)
    .values({
      id,
      userId,
      sha256: s,
      mediaType: "photo",
      mimeType: "image/jpeg",
      ext: "jpg",
      takenAt: now,
      dateGroup: new Date(now).toISOString().slice(0, 10),
      width: 10,
      height: 10,
      thumbhash: "AQAAAA==",
      r2KeyOriginal: `users/${userId}/originals/${s}.jpg`,
      r2KeyThumb: `users/${userId}/thumbs/${s}.webp`,
      fileSize: 10,
      thumbSize: 1,
      status: "ready",
      latitude: 19.5,
      longitude: -96.9,
      city: "Xalapa",
      country: "México",
      caption: "playa secreta",
      tags: '["secreta"]',
      createdAt: now,
      updatedAt: now,
      ...over,
    });
  return id;
}

const get = async (cookie: string, path: string) =>
  SELF.fetch(`http://localhost/v1${path}`, authed(cookie));
const post = (cookie: string, path: string, body: unknown = {}) =>
  SELF.fetch(
    `http://localhost/v1${path}`,
    authed(cookie, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

describe("carpeta privada", () => {
  it("un elemento privado desaparece de todos los listados y aparece solo en /private", async () => {
    const { cookie, userId } = await createUser();
    const id = await seed(userId);

    const album = await j(await post(cookie, "/albums", { title: "Viaje" }));
    await post(cookie, `/albums/${album.id}/media`, { mediaIds: [id] });
    const share = await j(await post(cookie, `/albums/${album.id}/share`));

    const listings = [
      "/timeline",
      "/timeline/months",
      "/timeline/memories",
      "/timeline/trips",
      "/timeline/recap",
      "/search?q=secreta",
      "/tags",
      "/locations",
      "/locations/places",
      "/cleaner/bursts",
      "/media/manifest",
      "/albums",
      `/albums/${album.id}`,
    ];
    // Si una ruta cambia de nombre, este test debe enterarse en vez de pasar en vacío.
    for (const path of listings) expect((await get(cookie, path)).status, path).toBe(200);
    expect((await (await get(cookie, "/timeline")).text()).includes(id)).toBe(true);

    const res = await post(cookie, "/private", { ids: [id], isPrivate: true });
    expect(res.status).toBe(200);
    expect((await j(res)).updated).toBe(1);

    for (const path of listings) {
      const body = await (await get(cookie, path)).text();
      expect(body.includes(id), `${path} expone el elemento`).toBe(false);
      // La búsqueda devuelve la propia consulta en su respuesta.
      if (!path.startsWith("/search")) {
        expect(body.includes("secreta"), `${path} expone la etiqueta`).toBe(false);
      }
      expect(body.includes("Xalapa"), `${path} expone el lugar`).toBe(false);
    }
    const publicAlbum = await SELF.fetch(`http://localhost/v1/albums/public/${share.shareToken}`);
    expect((await publicAlbum.text()).includes(id)).toBe(false);

    const priv = await j(await get(cookie, "/private"));
    expect(priv.items.map((i: { id: string }) => i.id)).toEqual([id]);

    // Al sacarlo vuelve al timeline, pero no a los álbumes donde estaba.
    await post(cookie, "/private", { ids: [id], isPrivate: false });
    expect((await (await get(cookie, "/timeline")).text()).includes(id)).toBe(true);
    const links = await getDb(env.DB).select().from(albumMedia).where(eq(albumMedia.mediaId, id));
    expect(links).toEqual([]);
  });

  it("no toca elementos de otra cuenta ni admite agregarlos a un álbum mientras son privados", async () => {
    const owner = await createUser();
    const other = await createUser();
    const id = await seed(owner.userId);
    expect(
      (await j(await post(other.cookie, "/private", { ids: [id], isPrivate: true }))).updated,
    ).toBe(0);

    await post(owner.cookie, "/private", { ids: [id], isPrivate: true });
    const album = await j(await post(owner.cookie, "/albums", { title: "A" }));
    await post(owner.cookie, `/albums/${album.id}/media`, { mediaIds: [id] });
    const links = await getDb(env.DB).select().from(albumMedia).where(eq(albumMedia.mediaId, id));
    expect(links).toEqual([]);
  });
});
