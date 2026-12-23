import { createHash } from "node:crypto";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import type { SourceEntry } from "./entries";
import { parseTakeoutEntries } from "./parser";

export interface DrillExpectedItem {
  sha256: string;
  name: string;
  photoTakenTimeMs: number | null;
  albums: string[];
  favorite: boolean;
  description: string | null;
}

async function walkDir(root: string, current = root): Promise<string[]> {
  const entries = await readdir(current, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name === "__MACOSX" || entry.name.startsWith("._")) continue;
    const full = join(current, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walkDir(root, full)));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

describe.skipIf(!process.env.TAKEOUT_DIR)("generador de expected.json para ensayo Takeout", () => {
  it("parsea TAKEOUT_DIR, calcula SHA-256 y escribe DRILL_OUT", async () => {
    const takeoutDir = process.env.TAKEOUT_DIR;
    if (!takeoutDir) return;
    const outPath = process.env.DRILL_OUT || join(takeoutDir, "drill-expected.json");

    const absPaths = await walkDir(takeoutDir);
    const sourceEntries: SourceEntry[] = [];

    for (const abs of absPaths) {
      const st = await stat(abs);
      const rel = relative(takeoutDir, abs).replace(/\\/g, "/");
      const name = basename(abs);
      const lastModified = Math.round(st.mtimeMs);
      sourceEntries.push({
        path: rel,
        name,
        size: st.size,
        lastModified,
        getFile: async () => {
          const buf = await readFile(abs);
          return new File([buf], name, { lastModified });
        },
        getText: () => readFile(abs, "utf8"),
      });
    }

    const parsed = await parseTakeoutEntries(sourceEntries);
    const bySha = new Map<
      string,
      {
        sha256: string;
        name: string;
        photoTakenTimeMs: number | null;
        albums: Set<string>;
        favorite: boolean;
        description: string | null;
      }
    >();

    for (const item of parsed.items) {
      const file = await item.getFile();
      const buf = Buffer.from(await file.arrayBuffer());
      if (buf.byteLength === 0) continue;
      const sha256 = createHash("sha256").update(buf).digest("hex");

      const existing = bySha.get(sha256);
      if (existing) {
        if (item.albumTitle) existing.albums.add(item.albumTitle);
        if (item.metadata?.isFavorite) existing.favorite = true;
        if (!existing.description && item.metadata?.caption) {
          existing.description = item.metadata.caption;
        }
        if (existing.photoTakenTimeMs == null && item.metadata?.takenAt != null) {
          existing.photoTakenTimeMs = item.metadata.takenAt;
        }
        continue;
      }

      const albums = new Set<string>();
      if (item.albumTitle) albums.add(item.albumTitle);
      bySha.set(sha256, {
        sha256,
        name: item.name,
        photoTakenTimeMs: item.metadata?.takenAt ?? null,
        albums,
        favorite: Boolean(item.metadata?.isFavorite),
        description: item.metadata?.caption ?? null,
      });
    }

    const output: DrillExpectedItem[] = Array.from(bySha.values()).map((x) => ({
      sha256: x.sha256,
      name: x.name,
      photoTakenTimeMs: x.photoTakenTimeMs,
      albums: Array.from(x.albums).sort((a, b) => a.localeCompare(b)),
      favorite: x.favorite,
      description: x.description,
    }));

    await writeFile(outPath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
    expect(output.length).toBeGreaterThan(0);
  });
});
