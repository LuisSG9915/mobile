/**
 * Ensamblado determinista de respaldos D1 restaurables en una sola pasada.
 *
 * Resuelve tres limitaciones reales de `wrangler d1 export` sobre bases con FTS5:
 * 1. D1 no exporta tablas virtuales (`media_fts`), lo que obliga a exportar con
 *    `--table ...`; ese modo omite TODOS los índices secundarios (`CREATE INDEX` /
 *    `CREATE UNIQUE INDEX`) y los triggers.
 * 2. `wrangler d1 export` emite las tablas según el `rowid` de `sqlite_master`
 *    (p. ej. `account` y `media` antes que `user`), lo que rompe `wrangler d1
 *    execute --remote --file` con `no such table: main.user` porque D1 ejecuta
 *    con `PRAGMA foreign_keys = ON`.
 * 3. `session` y `verification` se excluyen de los datos para no volcar tokens
 *    efímeros, pero su DDL vacío debe existir al restaurar para poder iniciar
 *    sesión con better-auth.
 */

const EPHEMERAL_TABLES = new Set(["session", "verification"]);

/**
 * Divide un script SQL en sentencias respetando literales `'...'`, `"..."`,
 * `` `...` ``, bloques `BEGIN ... END` (triggers) y comentarios `--` / `/* ... *\/`.
 */
export function splitSqlStatements(sql) {
  const statements = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLineComment = false;
  let inBlockComment = false;
  let triggerDepth = 0;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (inLineComment) {
      cur += ch;
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      cur += ch;
      if (ch === "*" && next === "/") {
        cur += next;
        i++;
        inBlockComment = false;
      }
      continue;
    }
    if (inSingle) {
      cur += ch;
      if (ch === "'") {
        if (next === "'") {
          cur += next;
          i++;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      cur += ch;
      if (ch === '"') {
        if (next === '"') {
          cur += next;
          i++;
        } else {
          inDouble = false;
        }
      }
      continue;
    }
    if (inBacktick) {
      cur += ch;
      if (ch === "`") inBacktick = false;
      continue;
    }

    if (ch === "-" && next === "-") {
      cur += ch + next;
      i++;
      inLineComment = true;
      continue;
    }
    if (ch === "/" && next === "*") {
      cur += ch + next;
      i++;
      inBlockComment = true;
      continue;
    }
    if (ch === "'") {
      cur += ch;
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      cur += ch;
      inDouble = true;
      continue;
    }
    if (ch === "`") {
      cur += ch;
      inBacktick = true;
      continue;
    }

    // Detectar bloques BEGIN ... END; de CREATE TRIGGER para no cortar en ';' internos
    if (/\bCREATE\s+TRIGGER\b/i.test(cur)) {
      const rest = sql.slice(i);
      const wordMatch = rest.match(/^([A-Za-z_]+)/);
      if (wordMatch && (i === 0 || !/[A-Za-z0-9_]/.test(sql[i - 1]))) {
        const upper = wordMatch[1].toUpperCase();
        if (upper === "BEGIN") {
          triggerDepth++;
          cur += wordMatch[1];
          i += wordMatch[1].length - 1;
          continue;
        }
        if (upper === "END" && triggerDepth > 0) {
          triggerDepth--;
          cur += wordMatch[1];
          i += wordMatch[1].length - 1;
          continue;
        }
      }
    }

    cur += ch;
    if (ch === ";" && triggerDepth === 0) {
      const trimmed = cur.trim();
      if (trimmed && trimmed !== ";") statements.push(trimmed);
      cur = "";
    }
  }

  const tail = cur.trim();
  if (tail && tail !== ";") {
    statements.push(tail.endsWith(";") ? tail : `${tail};`);
  }
  return statements;
}

/** Tablas cuyos DATOS deben exportarse con `wrangler d1 export --no-schema`. */
export function selectExportDataTables(schemaRows) {
  return schemaRows
    .filter(
      (r) =>
        r.type === "table" &&
        typeof r.name === "string" &&
        typeof r.sql === "string" &&
        !r.name.startsWith("sqlite_") &&
        !r.name.startsWith("_cf_") &&
        !r.name.startsWith("media_fts") &&
        !/^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(r.sql) &&
        !EPHEMERAL_TABLES.has(r.name),
    )
    .map((r) => r.name)
    .sort();
}

/** Extrae las tablas padre referenciadas por `REFERENCES <tabla>` dentro de un `CREATE TABLE`. */
export function extractForeignKeyParents(createTableSql, selfName) {
  const parents = new Set();
  const regex = /\bREFERENCES\s+(?:`([^`]+)`|"([^"]+)"|'([^']+)'|([A-Za-z0-9_]+))/gi;
  for (const match of createTableSql.matchAll(regex)) {
    const target = match[1] ?? match[2] ?? match[3] ?? match[4];
    if (target && target !== selfName) parents.add(target);
  }
  return [...parents];
}

/** Ordena tablas de forma determinista garantizando padres antes que hijos (Kahn). */
export function topologicalSortTables(tableNames, depsByTable) {
  const known = new Set(tableNames);
  const inDegree = new Map();
  const dependents = new Map();

  for (const name of tableNames) {
    inDegree.set(name, 0);
    dependents.set(name, []);
  }

  for (const name of tableNames) {
    const parents = (depsByTable.get(name) ?? []).filter((p) => known.has(p));
    const uniqueParents = [...new Set(parents)];
    inDegree.set(name, uniqueParents.length);
    for (const parent of uniqueParents) {
      dependents.get(parent).push(name);
    }
  }

  const queue = tableNames.filter((n) => inDegree.get(n) === 0).sort();
  const ordered = [];

  while (queue.length > 0) {
    const current = queue.shift();
    ordered.push(current);
    for (const child of dependents.get(current) ?? []) {
      const next = inDegree.get(child) - 1;
      inDegree.set(child, next);
      if (next === 0) {
        queue.push(child);
        queue.sort();
      }
    }
  }

  // Fallback defensivo si alguna migración futura introdujera un ciclo
  if (ordered.length < tableNames.length) {
    const seen = new Set(ordered);
    for (const name of [...tableNames].sort()) {
      if (!seen.has(name)) ordered.push(name);
    }
  }

  return ordered;
}

function parseInsertTargetTable(stmt) {
  const m = stmt.match(
    /^\s*INSERT\s+(?:OR\s+[A-Z]+\s+)?INTO\s+(?:`([^`]+)`|"([^"]+)"|'([^']+)'|([A-Za-z0-9_]+))/i,
  );
  return m ? (m[1] ?? m[2] ?? m[3] ?? m[4]) : null;
}

function ensureSemicolon(sql) {
  const trimmed = sql.trim();
  return trimmed.endsWith(";") ? trimmed : `${trimmed};`;
}

function normalizeCreateTableSql(name, sql) {
  const stmt = ensureSemicolon(sql);
  if (name === "d1_migrations" && !/\bIF\s+NOT\s+EXISTS\b/i.test(stmt)) {
    return stmt.replace(/^\s*CREATE\s+TABLE\s+/i, "CREATE TABLE IF NOT EXISTS ");
  }
  return stmt;
}

function normalizeCreateIndexSql(sql) {
  const stmt = ensureSemicolon(sql);
  if (/\bIF\s+NOT\s+EXISTS\b/i.test(stmt)) return stmt;
  return stmt.replace(
    /^\s*CREATE\s+(UNIQUE\s+)?INDEX\s+/i,
    (_, unique) => `CREATE ${unique ?? ""}INDEX IF NOT EXISTS `,
  );
}

/**
 * Construye el `INSERT INTO media_fts (...) SELECT ... FROM media m` ajustándose
 * dinámicamente a las columnas reales declaradas en `CREATE VIRTUAL TABLE media_fts`
 * (compatible tanto con migración 0015 como con 0016+).
 */
export function buildMediaFtsRebuildSql(mediaFtsCreateSql) {
  const openIdx = mediaFtsCreateSql.indexOf("(");
  const closeIdx = mediaFtsCreateSql.lastIndexOf(")");
  if (openIdx < 0 || closeIdx <= openIdx) return null;

  const body = mediaFtsCreateSql.slice(openIdx + 1, closeIdx);
  const cols = [];
  for (const rawPart of body.split(",")) {
    const part = rawPart.trim();
    if (!part || /^tokenize\s*=/i.test(part) || /^content[_a-z]*\s*=/i.test(part)) continue;
    const colMatch = part.match(/^(?:`([^`]+)`|"([^"]+)"|([A-Za-z0-9_]+))/);
    const col = colMatch ? (colMatch[1] ?? colMatch[2] ?? colMatch[3]) : null;
    if (col) cols.push(col);
  }
  if (cols.length === 0) return null;

  const exprForColumn = (col) => {
    if (col === "media_id") return "m.id";
    if (col === "user_id") return "m.user_id";
    if (col === "ai_tags") {
      return "COALESCE((SELECT GROUP_CONCAT(t.tag, ' ') FROM `media_ai_tags` t WHERE t.media_id = m.id), '')";
    }
    return `COALESCE(m.\`${col}\`, '')`;
  };

  const colList = cols.join(", ");
  const selectList = cols.map(exprForColumn).join(",\n  ");
  return `INSERT INTO \`media_fts\` (${colList})\nSELECT\n  ${selectList}\nFROM \`media\` m\nWHERE m.deleted_at IS NULL;`;
}

/**
 * Ensambla un volcado SQL completo y restaurable con `PRAGMA foreign_keys = ON`:
 *  1. `CREATE TABLE` de tablas normales en orden topológico (incluye `session` y `verification` vacías).
 *  2. `INSERT INTO` agrupados en el mismo orden topológico (padres antes que hijos).
 *  3. `CREATE [UNIQUE] INDEX IF NOT EXISTS` de todos los índices secundarios.
 *  4. `CREATE VIRTUAL TABLE media_fts`, repoblación desde `media`/`media_ai_tags` y `CREATE TRIGGER`.
 */
export function assembleD1BackupSql(schemaRows, rawDataSql) {
  const normalTables = new Map();
  const virtualTables = [];
  const indexes = [];
  const triggers = [];

  for (const row of schemaRows) {
    if (!row?.sql || !row?.name) continue;
    if (row.name.startsWith("sqlite_") || row.name.startsWith("_cf_")) continue;

    if (row.type === "table") {
      // Tablas sombra internas de FTS5 (`media_fts_data`, `media_fts_idx`, etc.): las crea SQLite
      if (/^media_fts_/.test(row.name)) continue;
      if (/^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(row.sql)) {
        virtualTables.push(row);
      } else {
        normalTables.set(row.name, row.sql);
      }
    } else if (row.type === "index") {
      indexes.push(row);
    } else if (row.type === "trigger") {
      triggers.push(row);
    }
  }

  if (normalTables.size === 0) {
    throw new Error("assembleD1BackupSql: sqlite_master no devolvió ninguna tabla normal.");
  }

  const depsByTable = new Map();
  for (const [name, sql] of normalTables) {
    depsByTable.set(name, extractForeignKeyParents(sql, name));
  }
  const orderedTables = topologicalSortTables([...normalTables.keys()], depsByTable);

  const insertsByTable = new Map();
  for (const stmt of splitSqlStatements(rawDataSql)) {
    if (/^\s*PRAGMA\b/i.test(stmt) || /^\s*CREATE\s+TABLE\b/i.test(stmt)) continue;
    if (!/^\s*INSERT\b/i.test(stmt)) continue;
    const target = parseInsertTargetTable(stmt);
    if (!target || EPHEMERAL_TABLES.has(target) || target.startsWith("media_fts")) continue;
    if (target === "d1_migrations" && /^\s*INSERT\s+INTO\b/i.test(stmt)) {
      // En D1 virgen `d1_migrations` puede no existir o existir vacía; OR IGNORE evita choques
      const safeStmt = stmt.replace(/^\s*INSERT\s+INTO\b/i, "INSERT OR IGNORE INTO");
      const list = insertsByTable.get(target) ?? [];
      list.push(ensureSemicolon(safeStmt));
      insertsByTable.set(target, list);
      continue;
    }
    const list = insertsByTable.get(target) ?? [];
    list.push(ensureSemicolon(stmt));
    insertsByTable.set(target, list);
  }

  const out = [
    "-- Respaldo completo de catálogo D1 (esquema + datos + índices + FTS5)",
    "-- Generado por scripts/export-d1-backup.mjs",
  ];

  // 1. Esquema relacional en orden padre → hijo
  for (const name of orderedTables) {
    out.push(normalizeCreateTableSql(name, normalTables.get(name)));
  }

  // 2. Datos en el mismo orden topológico (compatible con PRAGMA foreign_keys = ON)
  for (const name of orderedTables) {
    const rows = insertsByTable.get(name);
    if (rows?.length) {
      out.push(...rows);
      insertsByTable.delete(name);
    }
  }
  // Cualquier tabla remanente no listada en normalTables
  for (const [, rows] of insertsByTable) {
    if (rows?.length) out.push(...rows);
  }

  // 3. Índices secundarios (incluye UNIQUE: user_email_unique, media_user_sha, session_token_unique, etc.)
  const sortedIndexes = [...indexes].sort((a, b) => a.name.localeCompare(b.name));
  for (const idx of sortedIndexes) {
    out.push(normalizeCreateIndexSql(idx.sql));
  }

  // 4. Tablas virtuales FTS5 + reconstrucción del índice + triggers de sincronización
  for (const vt of virtualTables) {
    out.push(ensureSemicolon(vt.sql));
    if (vt.name === "media_fts") {
      const rebuildSql = buildMediaFtsRebuildSql(vt.sql);
      if (rebuildSql) out.push(rebuildSql);
    }
  }

  const sortedTriggers = [...triggers].sort((a, b) => a.name.localeCompare(b.name));
  for (const trg of sortedTriggers) {
    out.push(ensureSemicolon(trg.sql));
  }

  return `${out.join("\n")}\n`;
}
