import * as FileSystem from "expo-file-system/legacy";
import * as MediaLibrary from "expo-media-library/legacy";
import * as Network from "expo-network";
import { api } from "../api/client";
import { fromWallClockUtc } from "../lib/wall-clock";
import { registerRestoredAsset } from "../queue/db";
import { sha256File } from "../queue/hash";
import { saveRestoredMedia } from "./native-media";
import { albumRelativePath, mimeForExt, restoreFilename } from "./plan";
import type { RestoreDeps } from "./processor";

/** Dependencias reales (Android/iOS). `wifiOnly` exige Wi-Fi o Ethernet. */
export function createRestoreDeps(opts: { wifiOnly: () => boolean }): RestoreDeps {
  return {
    getDownload: (id) => api.downloadMedia(id),
    async download(url, localName) {
      const target = `${FileSystem.cacheDirectory}${localName}`;
      const { uri, status } = await FileSystem.downloadAsync(url, target);
      if (status >= 400) {
        await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
        throw new Error(`Descarga fallida (${status})`);
      }
      return uri;
    },
    sha256: sha256File,
    async saveToLibrary(uri, item) {
      const displayName = restoreFilename(item);
      const nativeRow = await saveRestoredMedia(
        uri,
        displayName,
        item.mimeType ?? mimeForExt(item.ext),
        item.mediaType,
        albumRelativePath(item.albumTitle),
        fromWallClockUtc(item.takenAt),
        item.isFavorite,
        item.caption,
      );

      let assetId: string;
      let assetUri: string;
      let filename: string | null;

      if (nativeRow) {
        assetId = nativeRow.id;
        assetUri = nativeRow.data
          ? nativeRow.data.startsWith("file://")
            ? nativeRow.data
            : `file://${nativeRow.data}`
          : nativeRow.contentUri;
        filename = nativeRow.displayName ?? displayName;
      } else {
        const perm = await MediaLibrary.getPermissionsAsync();
        if (!perm.granted && !(await MediaLibrary.requestPermissionsAsync()).granted) {
          throw new Error("Permiso denegado para guardar en la galería");
        }
        const asset = await MediaLibrary.createAssetAsync(uri);
        assetId = asset.id;
        assetUri = asset.uri;
        filename = asset.filename ?? null;
      }

      registerRestoredAsset({
        assetId,
        uri: assetUri,
        filename,
        mediaType: item.mediaType,
        takenAt: item.takenAt,
        sha256: item.sha256,
        remoteId: item.remoteId,
      });

      return { localAssetId: assetId };
    },
    deleteFile: (uri) => FileSystem.deleteAsync(uri, { idempotent: true }),
    freeBytes: () => FileSystem.getFreeDiskStorageAsync(),
    async networkOk() {
      const s = await Network.getNetworkStateAsync();
      if (!s.isConnected) return false;
      if (!opts.wifiOnly()) return true;
      return (
        s.type === Network.NetworkStateType.WIFI || s.type === Network.NetworkStateType.ETHERNET
      );
    },
  };
}
