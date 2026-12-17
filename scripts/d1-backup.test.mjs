import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import {
  assembleD1BackupSql,
  buildMediaFtsRebuildSql,
  selectExportDataTables,
  topologicalSortTables,
} from "./lib/d1-backup.mjs";

const SAMPLE_SCHEMA = [
  {
    type: "table",
    name: "d1_migrations",
    tbl_name: "d1_migrations",
    sql: 'CREATE TABLE "d1_migrations"(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)',
  },
  // Orden deliberadamente invertido (igual que sqlite_master en producción):
  // `account`, `media` y `album` aparecen ANTES que `user` y `media`.
  {
    type: "table",
    name: "account",
    tbl_name: "account",
    sql: "CREATE TABLE `account` (`id` text PRIMARY KEY NOT NULL, `user_id` text NOT NULL, FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE cascade)",
  },
  {
    type: "table",
    name: "album",
    tbl_name: "album",
    sql: "CREATE TABLE `album` (`id` text PRIMARY KEY NOT NULL, `user_id` text NOT NULL, `title` text NOT NULL, `cover_media_id` text, `share_token` text, FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE cascade, FOREIGN KEY (`cover_media_id`) REFERENCES `media`(`id`) ON DELETE set null)",
  },
  {
    type: "table",
    name: "media",
    tbl_name: "media",
    sql: "CREATE TABLE `media` (`id` text PRIMARY KEY NOT NULL, `user_id` text NOT NULL, `sha256` text NOT NULL, `ext` text NOT NULL, `caption` text, `tags` text, `city` text, `country` text, `location_name` text, `camera_make` text, `camera_model` text, `lens_model` text, `ocr_text` text, `status` text DEFAULT 'ready' NOT NULL, `deleted_at` integer, FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE cascade)",
  },
  {
    type: "table",
    name: "user",
    tbl_name: "user",
    sql: "CREATE TABLE `user` (`id` text PRIMARY KEY NOT NULL, `name` text NOT NULL, `email` text NOT NULL)",
  },
  {
    type: "table",
    name: "session",
    tbl_name: "session",
    sql: "CREATE TABLE `session` (`id` text PRIMARY KEY NOT NULL, `token` text NOT NULL, `user_id` text NOT NULL, FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE cascade)",
  },
  {
    type: "table",
    name: "verification",
    tbl_name: "verification",
    sql: "CREATE TABLE `verification` (`id` text PRIMARY KEY NOT NULL, `identifier` text NOT NULL, `value` text NOT NULL)",
  },
  {
    type: "table",
    name: "media_tags",
    tbl_name: "media_tags",
    sql: "CREATE TABLE `media_tags` (`media_id` text NOT NULL, `user_id` text NOT NULL, `tag` text NOT NULL, PRIMARY KEY(`media_id`, `tag`), FOREIGN KEY (`media_id`) REFERENCES `media`(`id`) ON DELETE cascade, FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE cascade)",
  },
  {
    type: "table",
    name: "media_ai_tags",
    tbl_name: "media_ai_tags",
    sql: "CREATE TABLE `media_ai_tags` (`media_id` text NOT NULL, `tag` text NOT NULL, PRIMARY KEY(`media_id`, `tag`), FOREIGN KEY (`media_id`) REFERENCES `media`(`id`) ON DELETE CASCADE)",
  },
  {
    type: "table",
    name: "media_fts",
    tbl_name: "media_fts",
    sql: "CREATE VIRTUAL TABLE `media_fts` USING fts5(media_id UNINDEXED, user_id UNINDEXED, caption, tags, city, country, location_name, ext, ai_tags, camera_make, camera_model, lens_model, ocr_text, tokenize = 'unicode61 remove_diacritics 2')",
  },
  {
    type: "table",
    name: "media_fts_data",
    tbl_name: "media_fts_data",
    sql: "CREATE TABLE 'media_fts_data'(id INTEGER PRIMARY KEY, block BLOB)",
  },
  {
    type: "index",
    name: "user_email_unique",
    tbl_name: "user",
    sql: "CREATE UNIQUE INDEX `user_email_unique` ON `user` (`email`)",
  },
  {
    type: "index",
    name: "session_token_unique",
    tbl_name: "session",
    sql: "CREATE UNIQUE INDEX `session_token_unique` ON `session` (`token`)",
  },
  {
    type: "index",
    name: "media_user_sha",
    tbl_name: "media",
    sql: "CREATE UNIQUE INDEX `media_user_sha` ON `media` (`user_id`,`sha256`)",
  },
  {
    type: "trigger",
    name: "trg_media_fts_delete",
    tbl_name: "media",
    sql: "CREATE TRIGGER `trg_media_fts_delete`\nAFTER DELETE ON `media`\nBEGIN\n  DELETE FROM `media_fts` WHERE media_id = OLD.id;\n  DELETE FROM `media_tags` WHERE media_id = OLD.id;\nEND",
  },
];

const SAMPLE_RAW_DATA = `
PRAGMA defer_foreign_keys=TRUE;
INSERT INTO "account" ("id","user_id") VALUES('acc1','u1');
INSERT INTO "album" ("id","user_id","title","cover_media_id","share_token") VALUES('alb1','u1','Viaje;\nPlaya','m1','tok1');
INSERT INTO "media" ("id","user_id","sha256","ext","caption","tags","city","country","location_name","camera_make","camera_model","lens_model","ocr_text","status","deleted_at") VALUES('m1','u1','sha_1','jpg','Atardecer; en Oaxaca','["playa"]','Puerto Escondido','México',NULL,'Pixel','8 Pro',NULL,'Ticket 123','ready',NULL);
INSERT INTO "user" ("id","name","email") VALUES('u1','Luis','luis@example.com');
INSERT INTO "media_ai_tags" ("media_id","tag") VALUES('m1','sunset');
INSERT INTO "d1_migrations" ("id","name","applied_at") VALUES(1,'0000_init.sql','2026-10-05 00:00:00');
`;

describe("d1-backup assembler", () => {
  it("excluye tablas efímeras y FTS5 de la lista de datos a exportar", () => {
    const tables = selectExportDataTables(SAMPLE_SCHEMA);
    assert.deepEqual(tables, [
      "account",
      "album",
      "d1_migrations",
      "media",
      "media_ai_tags",
      "media_tags",
      "user",
    ]);
  });

  it("ordena padres antes que hijos (user → media → album)", () => {
    const deps = new Map([
      ["album", ["user", "media"]],
      ["media", ["user"]],
      ["account", ["user"]],
      ["user", []],
    ]);
    const sorted = topologicalSortTables(["album", "media", "account", "user"], deps);
    assert.ok(sorted.indexOf("user") < sorted.indexOf("account"));
    assert.ok(sorted.indexOf("user") < sorted.indexOf("media"));
    assert.ok(sorted.indexOf("media") < sorted.indexOf("album"));
  });

  it("genera rebuild de media_fts tanto para esquema 0015 como 0016", () => {
    const sql0015 = buildMediaFtsRebuildSql(
      "CREATE VIRTUAL TABLE `media_fts` USING fts5(media_id UNINDEXED, user_id UNINDEXED, caption, ai_tags, tokenize = 'unicode61')",
    );
    assert.match(sql0015, /INSERT INTO `media_fts` \(media_id, user_id, caption, ai_tags\)/);
    assert.doesNotMatch(sql0015, /ocr_text/);

    const sql0016 = buildMediaFtsRebuildSql(SAMPLE_SCHEMA.find((r) => r.name === "media_fts").sql);
    assert.match(sql0016, /camera_make, camera_model, lens_model, ocr_text/);
  });

  it("produce un SQL restaurable en sqlite3 con PRAGMA foreign_keys = ON, índices UNIQUE y FTS5 poblado", () => {
    const assembled = assembleD1BackupSql(SAMPLE_SCHEMA, SAMPLE_RAW_DATA);

    // Sin tablas sombra duplicadas de FTS5
    assert.doesNotMatch(assembled, /media_fts_data/);

    const probe = spawnSync("sqlite3", ["--version"], { encoding: "utf8" });
    if (probe.status !== 0) return;

    const verifyScript = [
      "PRAGMA foreign_keys = ON;",
      assembled,
      "SELECT 'FK_ERR=' || count(*) FROM pragma_foreign_key_check();",
      "PRAGMA integrity_check;",
      "SELECT 'USERS=' || count(*) FROM user;",
      "SELECT 'SESSIONS=' || count(*) FROM session;",
      "SELECT 'FTS_OAXACA=' || count(*) FROM media_fts WHERE media_fts MATCH 'Oaxaca';",
      "SELECT 'FTS_SUNSET=' || count(*) FROM media_fts WHERE media_fts MATCH 'sunset';",
      "SELECT 'FTS_OCR=' || count(*) FROM media_fts WHERE media_fts MATCH 'Ticket';",
      "SELECT 'IDX_SHA=' || count(*) FROM sqlite_master WHERE type='index' AND name='media_user_sha';",
    ].join("\n");

    const res = spawnSync("sqlite3", ["-bail", ":memory:"], {
      input: verifyScript,
      encoding: "utf8",
    });
    assert.equal(res.status, 0, `sqlite3 falló: ${res.stderr}`);
    assert.match(res.stdout, /FK_ERR=0/);
    assert.match(res.stdout, /\bok\b/);
    assert.match(res.stdout, /USERS=1/);
    assert.match(res.stdout, /SESSIONS=0/);
    assert.match(res.stdout, /FTS_OAXACA=1/);
    assert.match(res.stdout, /FTS_SUNSET=1/);
    assert.match(res.stdout, /FTS_OCR=1/);
    assert.match(res.stdout, /IDX_SHA=1/);
  });
});
