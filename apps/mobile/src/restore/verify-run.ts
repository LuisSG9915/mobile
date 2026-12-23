import * as FileSystem from "expo-file-system/legacy";
import { Platform } from "react-native";
import { fromWallClockUtc } from "../lib/wall-clock";
import { sha256File } from "../queue/hash";
import { inspectMedia } from "./native-media";
import { albumRelativePath } from "./plan";
import { listDoneForVerify } from "./store";
import { type VerifyStatus, verifyRestoredItem } from "./verify";

export interface RestoreVerifyReportItem {
  remoteId: string;
  expected: {
    sha256: string;
    takenAt: number;
    takenAtEpoch: number;
    albumTitle: string | null;
    relativePath: string;
    isFavorite: boolean;
    caption: string | null;
  };
  actual: {
    sha256: string | null;
    dateTaken: number | null;
    relativePath: string | null;
    displayName: string | null;
    isFavorite: boolean | null;
    description: string | null;
  } | null;
  status: VerifyStatus;
  problems: string[];
}

export interface RestoreVerifyReport {
  checkedAt: string;
  device: {
    platform: string;
    osVersion: string;
  };
  total: number;
  ok: number;
  warn: number;
  fail: number;
  items: RestoreVerifyReportItem[];
}

export interface RestoreVerifyRunResult {
  report: RestoreVerifyReport;
  fileUri: string;
}

/**
 * Recorre todos los ítems restaurados (`done`) del usuario, inspecciona su fila en MediaStore
 * y recalcula su SHA-256 desde el content URI. Guarda el informe JSON en `documentDirectory`.
 */
export async function runRestoreVerification(
  userId: string,
  onProgress?: (checked: number, total: number) => void,
): Promise<RestoreVerifyRunResult> {
  const rows = listDoneForVerify(userId);
  const items: RestoreVerifyReportItem[] = [];
  let ok = 0;
  let warn = 0;
  let fail = 0;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const actualRow = row.localAssetId
      ? await inspectMedia(row.localAssetId, row.mediaType).catch(() => null)
      : null;
    const actualSha = actualRow ? await sha256File(actualRow.contentUri).catch(() => null) : null;

    const result = verifyRestoredItem(
      {
        sha256: row.sha256,
        takenAt: row.takenAt,
        albumTitle: row.albumTitle,
        isFavorite: row.isFavorite,
        caption: row.caption,
      },
      actualRow,
      actualSha,
    );

    if (result.status === "ok") ok++;
    else if (result.status === "warn") warn++;
    else fail++;

    items.push({
      remoteId: row.remoteId,
      expected: {
        sha256: row.sha256,
        takenAt: row.takenAt,
        takenAtEpoch: fromWallClockUtc(row.takenAt),
        albumTitle: row.albumTitle,
        relativePath: albumRelativePath(row.albumTitle),
        isFavorite: row.isFavorite,
        caption: row.caption,
      },
      actual: actualRow
        ? {
            sha256: actualSha,
            dateTaken: actualRow.dateTaken,
            relativePath: actualRow.relativePath,
            displayName: actualRow.displayName,
            isFavorite: actualRow.isFavorite,
            description: actualRow.description,
          }
        : null,
      status: result.status,
      problems: result.problems,
    });

    onProgress?.(i + 1, rows.length);
  }

  const report: RestoreVerifyReport = {
    checkedAt: new Date().toISOString(),
    device: {
      platform: Platform.OS,
      osVersion: String(Platform.Version),
    },
    total: rows.length,
    ok,
    warn,
    fail,
    items,
  };

  const baseDir = FileSystem.documentDirectory ?? FileSystem.cacheDirectory ?? "";
  const fileUri = `${baseDir}restore-report-${Date.now()}.json`;
  await FileSystem.writeAsStringAsync(fileUri, JSON.stringify(report, null, 2), {
    encoding: FileSystem.EncodingType.UTF8,
  });

  return { report, fileUri };
}
