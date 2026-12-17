#!/usr/bin/env node
/**
 * Exporta un respaldo íntegro y restaurable en una sola pasada de Cloudflare D1:
 *   node scripts/export-d1-backup.mjs --db photos-db --output backups/d1-manual.sql
 *
 * Extrae el esquema completo (tablas normales, session/verification vacías,
 * todos los índices secundarios, tabla virtual FTS5 y triggers) desde
 * `sqlite_master`, exporta los datos con `wrangler d1 export --no-schema` y los
 * ensambla en orden topológico padre → hijo (compatible con `PRAGMA foreign_keys = ON`
 * en `wrangler d1 execute --remote --file`), generando además `<output>.sha256`.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assembleD1BackupSql, selectExportDataTables } from "./lib/d1-backup.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const WRANGLER = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");

const args = process.argv.slice(2);
const argValue = (flag, fallback) => {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
};

const dbName = argValue("--db", "photos-db");
const outputRel = argValue("--output", null);
if (!outputRel) {
  console.error("Uso: node scripts/export-d1-backup.mjs --db <nombre> --output <ruta.sql>");
  process.exit(1);
}

const outputPath = path.resolve(process.cwd(), outputRel);
mkdirSync(path.dirname(outputPath), { recursive: true });
const rawTmpPath = `${outputPath}.raw-data.tmp`;

function runWrangler(wranglerArgs) {
  const res = spawnSync(process.execPath, [WRANGLER, ...wranglerArgs], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
  });
  if (res.status !== 0) {
    console.error(`wrangler ${wranglerArgs.slice(0, 3).join(" ")} falló (exit ${res.status}):`);
    if (res.stdout) console.error(res.stdout);
    if (res.stderr) console.error(res.stderr);
    process.exit(res.status || 1);
  }
  return res.stdout;
}

try {
  // 1. Leer esquema completo desde sqlite_master (tablas, índices, FTS5 y triggers)
  const schemaStdout = runWrangler([
    "d1",
    "execute",
    dbName,
    "--remote",
    "--json",
    "--command",
    "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY rowid",
  ]);
  const jsonStart = schemaStdout.indexOf("[");
  const jsonEnd = schemaStdout.lastIndexOf("]");
  if (jsonStart < 0 || jsonEnd <= jsonStart) {
    throw new Error("No se pudo parsear JSON de sqlite_master devuelto por wrangler.");
  }
  const parsed = JSON.parse(schemaStdout.slice(jsonStart, jsonEnd + 1));
  const schemaRows = parsed[0]?.results ?? [];

  const dataTables = selectExportDataTables(schemaRows);
  if (dataTables.length === 0) {
    throw new Error(`No se encontraron tablas de datos exportables en ${dbName}.`);
  }

  console.log(
    `[d1-backup] Tablas de datos a exportar (${dataTables.length}): ${dataTables.join(", ")}`,
  );

  // 2. Exportar únicamente las filas (--no-schema) de las tablas de datos
  const tableArgs = dataTables.flatMap((t) => ["--table", t]);
  runWrangler([
    "d1",
    "export",
    dbName,
    "--remote",
    "--no-schema",
    "--skip-confirmation",
    "--output",
    rawTmpPath,
    ...tableArgs,
  ]);

  const rawDataSql = readFileSync(rawTmpPath, "utf8");
  const assembledSql = assembleD1BackupSql(schemaRows, rawDataSql);
  writeFileSync(outputPath, assembledSql, "utf8");

  const size = statSync(outputPath).size;
  if (size <= 0 || !/CREATE TABLE/i.test(assembledSql)) {
    throw new Error("El respaldo ensamblado quedó vacío o sin sentencias CREATE TABLE.");
  }

  // Formato compatible con `sha256sum -c` y `shasum -a 256 -c`
  const sha256 = createHash("sha256").update(assembledSql, "utf8").digest("hex");
  const displayPath = path.relative(process.cwd(), outputPath) || path.basename(outputPath);
  writeFileSync(`${outputPath}.sha256`, `${sha256}  ${displayPath}\n`, "utf8");

  console.log(
    `[d1-backup] ✓ Exportado ${displayPath} (${(size / (1024 * 1024)).toFixed(2)} MiB, sha256=${sha256})`,
  );
} finally {
  rmSync(rawTmpPath, { force: true });
}
