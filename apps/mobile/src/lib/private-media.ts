import { SET_PRIVATE_MAX_IDS } from "@photos/shared";
import { api } from "../api/client";
import { forgetAssets } from "../people/db";
import { getActiveUserId, getAllLocalCopies, kvGet, kvSet } from "../queue/db";
import { deleteLocalAssets } from "./free-space";

const hiddenKey = () => `private_assets:${getActiveUserId() ?? "anon"}`;

let cache: { key: string; ids: ReadonlySet<string> } | null = null;

/**
 * Archivos del teléfono cuya copia en la nube es privada y que siguen en la galería del sistema
 * (el usuario no quiso borrarlos). La cuadrícula de la app los oculta.
 */
export function hiddenPrivateAssets(): ReadonlySet<string> {
  const key = hiddenKey();
  if (cache?.key === key) return cache.ids;
  let ids: string[] = [];
  try {
    ids = JSON.parse(kvGet(key) ?? "[]");
  } catch {}
  cache = { key, ids: new Set(ids) };
  return cache.ids;
}

function saveHidden(ids: Set<string>): void {
  const key = hiddenKey();
  kvSet(key, JSON.stringify([...ids]));
  cache = { key, ids };
}

/** Cambia la marca en el servidor y oculta o muestra las copias locales en la app. */
export async function setPrivate(remoteIds: string[], isPrivate: boolean): Promise<string[]> {
  const assetIds: string[] = [];
  for (let i = 0; i < remoteIds.length; i += SET_PRIVATE_MAX_IDS) {
    const ids = remoteIds.slice(i, i + SET_PRIVATE_MAX_IDS);
    await api.setPrivate({ ids, isPrivate });
    // Tras cada lote confirmado: si el siguiente falla, lo ya movido queda coherente.
    const local = getAllLocalCopies(ids);
    const hidden = new Set(hiddenPrivateAssets());
    for (const id of local) {
      if (isPrivate) hidden.add(id);
      else hidden.delete(id);
    }
    saveHidden(hidden);
    // Lo privado sale también de Personas; al volver, la siguiente pasada lo analiza de nuevo.
    if (isPrivate) forgetAssets(local);
    assetIds.push(...local);
  }
  return assetIds;
}

/** Borra del teléfono las copias de lo que se acaba de hacer privado. */
export async function deletePrivateLocalCopies(assetIds: string[]): Promise<number> {
  const deleted = await deleteLocalAssets(assetIds);
  if (deleted > 0) {
    const hidden = new Set(hiddenPrivateAssets());
    for (const id of assetIds) hidden.delete(id);
    saveHidden(hidden);
  }
  return deleted;
}
