import { hiddenPrivateAssets } from "../lib/private-media";
import { useSettings } from "../lib/store";
import { getFaceRows, getPersons } from "./db";
import type { FaceRow, Person } from "./types";

/** Con menos fotos suele ser alguien que pasaba por allí. */
export const MIN_PHOTOS = 3;

export type PersonSummary = Person & { photoCount: number; coverFaceId: number };

/** Solo álbumes elegidos y nunca nada privado, como la cuadrícula de Fotos. */
function visible(rows: FaceRow[]): FaceRow[] {
  const hidden = hiddenPrivateAssets();
  const albums = useSettings.getState().syncedAlbumIds;
  return rows.filter(
    (r) =>
      !hidden.has(r.assetId) &&
      (albums === null || (r.albumId !== null && albums.includes(r.albumId))),
  );
}

/** Personas que enseñar: primero las que tienen nombre y luego por número de fotos. */
export function listPeople(): PersonSummary[] {
  const byPerson = new Map<number, { photos: Set<string>; best: FaceRow }>();
  for (const row of visible(getFaceRows())) {
    const entry = byPerson.get(row.personId);
    if (!entry) {
      byPerson.set(row.personId, { photos: new Set([row.assetId]), best: row });
    } else {
      entry.photos.add(row.assetId);
      if (row.quality > entry.best.quality) entry.best = row;
    }
  }
  const people: PersonSummary[] = [];
  for (const person of getPersons()) {
    const entry = byPerson.get(person.id);
    if (!entry || (!person.name && entry.photos.size < MIN_PHOTOS)) continue;
    people.push({ ...person, photoCount: entry.photos.size, coverFaceId: entry.best.faceId });
  }
  return people.sort(
    (a, b) => Number(Boolean(b.name)) - Number(Boolean(a.name)) || b.photoCount - a.photoCount,
  );
}

/** Fotos de una persona, de la más reciente a la más antigua y sin repetir. */
export function photosOfPerson(personId: number): FaceRow[] {
  const seen = new Set<string>();
  return visible(getFaceRows(personId)).filter((r) => {
    if (seen.has(r.assetId)) return false;
    seen.add(r.assetId);
    return true;
  });
}
