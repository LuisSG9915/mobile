# Simulacro de Restauración (Restore Drill)

> Plan v2 · H1.5. Guía de ejecución para validar la recuperabilidad del catálogo D1 y objetos R2 ante desastre o corrupción.
> **Fecha de formulación:** 2026-10-24
> **Objetivo:** Demostrar que el respaldo diario en R2 puede restaurarse de forma íntegra en una base aislada sin afectar producción.

---

## 1. Parámetros de Recuperación (SLO)

| Métrica | Objetivo | Justificación |
| :--- | :---: | :--- |
| **RPO de catálogo (D1)** | **24 horas** | El backup diario corre a las 03:30 UTC en `.github/workflows/backup-d1.yml`, a un bucket separado (`photos-backups`). En el peor de los casos la pérdida máxima de metadatos es de 24 h. |
| **RPO de binarios (R2)** | **7 días** | Los originales son la fuente de verdad y la app los re-sube desde los dispositivos; la copia offsite 3-2-1 se actualiza semanalmente/manualmente ([backup-321.md](../backup-321.md)). Un RPO de 0 solo existe para lo que ya está en un dispositivo. |
| **RTO (Recovery Time Objective)** | **4 horas** | Detección, descarga de artefactos desde R2, provisionamiento de `photos-db-restore`, rehidratación SQL y validación de integridad. Se mide con los relojes de los pasos 1 y 5 de este documento. |

---

## 2. Entorno Aislado

El simulacro se realiza **estrictamente sobre una base aislada** (`photos-db-restore`), sin tocar la base activa de producción `photos-db` ni el bucket de producción. El respaldo se lee de `photos-backups`, que desde H1.5 está separado del bucket de fotos: restaurar no requiere dar permiso de escritura sobre `photos-media`.

> [!WARNING]
> **REGLA DE SEGURIDAD:**
> Nunca ejecutar comandos `wrangler d1 execute --remote` sobre bases productivas sin autorización explícita y credenciales verificadas. No alterar el `database_id` de `apps/api/wrangler.jsonc` durante simulacros.

---

## 3. Procedimiento Paso a Paso

### Paso 1: Localizar y descargar el respaldo más reciente de R2

```bash
# Descargar el volcado SQL y su checksum sha256 desde el bucket aislado photos-backups
# (sustituir <TIMESTAMP> por la marca del workflow Backup D1 o de export-d1-backup.mjs)
mkdir -p backups
node node_modules/wrangler/bin/wrangler.js r2 object get \
  photos-backups/d1/d1-<TIMESTAMP>.sql \
  --file backups/d1-restore.sql --remote

node node_modules/wrangler/bin/wrangler.js r2 object get \
  photos-backups/d1/d1-<TIMESTAMP>.sql.sha256 \
  --file backups/d1-restore.sql.sha256 --remote
```

### Paso 2: Verificar la integridad del archivo (Checksum + SQLite local)

> Cloudflare D1 bloquea `PRAGMA integrity_check` en `--remote` (`SQLITE_AUTH [code: 7500]`),
> por lo que la integridad estructural de páginas SQLite y llaves foráneas se valida localmente
> sobre el volcado antes de subirlo a la instancia remota, y en remoto se ejecuta `PRAGMA foreign_key_check`.

```bash
# macOS / Linux:
shasum -a 256 -c backups/d1-restore.sql.sha256   # o sha256sum -c

# Validación estructural y de llaves foráneas en SQLite efímero:
{ echo "PRAGMA foreign_keys = ON;"; cat backups/d1-restore.sql; echo "PRAGMA integrity_check;"; } \
  | sqlite3 -bail :memory:
```

### Paso 3: Crear la base de datos D1 efímera/aislada

```bash
node node_modules/wrangler/bin/wrangler.js d1 create photos-db-restore
```
*Anotar el `database_id` devuelto por Cloudflare para la instancia de prueba.*

### Paso 4: Restaurar el esquema y los datos

```bash
node node_modules/wrangler/bin/wrangler.js d1 execute photos-db-restore \
  --remote --file backups/d1-restore.sql --yes
```

### Paso 5: Ejecutar consultas de validación de integridad remota

```bash
# Comprobación remota de llaves foráneas (0 filas = sin violaciones)
node node_modules/wrangler/bin/wrangler.js d1 execute photos-db-restore \
  --remote --command "PRAGMA foreign_key_check;"

# Verificación y conteo de tablas, índices secundarios, triggers e índice FTS5
# (en un único SELECT escalar para respetar el límite de términos UNION ALL de D1)
node node_modules/wrangler/bin/wrangler.js d1 execute photos-db-restore \
  --remote --command "
    SELECT
      (SELECT count(*) FROM user) AS user,
      (SELECT count(*) FROM account) AS account,
      (SELECT count(*) FROM session) AS session,
      (SELECT count(*) FROM verification) AS verification,
      (SELECT count(*) FROM media) AS media,
      (SELECT count(*) FROM album) AS album,
      (SELECT count(*) FROM album_media) AS album_media,
      (SELECT count(*) FROM media_tags) AS media_tags,
      (SELECT count(*) FROM media_ai_tags) AS media_ai_tags,
      (SELECT count(*) FROM media_fts) AS media_fts,
      (SELECT count(*) FROM user_storage_stats) AS user_storage_stats,
      (SELECT count(*) FROM system_state) AS system_state,
      (SELECT count(*) FROM sqlite_master WHERE type='index' AND sql IS NOT NULL) AS secondary_indexes,
      (SELECT count(*) FROM sqlite_master WHERE type='trigger') AS triggers;
  "
```

### Paso 6: Limpieza posterior del simulacro

Una vez comprobada la integridad y los conteos, eliminar la base de datos temporal:

```bash
node node_modules/wrangler/bin/wrangler.js d1 delete photos-db-restore -y
rm -f backups/d1-restore.sql backups/d1-restore.sql.sha256
```

---

## 4. Resultado de Ejecución (Drill Log)

- **Fecha de ejecución:** `2026-12-15` (`02:44:31Z`)
- **Operador responsable:** `Luis (Owner / Operación)`
- **Archivo de respaldo probado:** `r2://photos-backups/d1/d1-2026-12-15T02-42-12Z.sql` (`3.30 MiB`)
- **Hash SHA-256 verificado:** `OK` (`8b21a52b2f02ffeb60633b278384b9c096ddaddbdfd664ce823c1f1569bacf93`)
- **ID de base aislada utilizada:** `fb9f8a34-3054-493b-8f37-50ea244d1e16` (`photos-db-restore`, región `WNAM`, eliminada al finalizar)
- **Tiempo total de restauración:** `10 segundos` (`0.17 minutos`, 9.618 queries ejecutadas en 362 ms — Objetivo RTO: < 240 min)
- **Resultado `PRAGMA integrity_check` (SQLite local con `foreign_keys=ON`) / `PRAGMA foreign_key_check` (D1 remoto):** `ok` / `0 violaciones`
- **Conteo de tablas críticas e índices (paridad 100 % contra `photos-db`):**
  - `user`: `3` (`3` en prod)
  - `account`: `3` (`3` en prod)
  - `session` / `verification`: `0` / `0` (tablas recreadas vacías por diseño; tokens efímeros excluidos)
  - `media`: `1839` (`1839` en prod; `1837` activos indexados en `media_fts`)
  - `album`: `1` (`1` en prod)
  - `album_media`: `30` (`30` en prod)
  - `media_tags` / `media_ai_tags`: `7679` / `0` (`7679` / `0` en prod)
  - `user_storage_stats`: `3` (`3` en prod, `drift = 0 B`)
  - `system_state` / `d1_migrations`: `4` / `16` (`4` / `16` en prod)
  - `secondary_indexes` / `triggers` / `media_fts MATCH 'jpg'`: `22` / `4` / `1640` (`22` / `4` / `1640` en prod)
- **Veredicto final:** `EXITOSO`
- **Incidencias o desviaciones observadas y corregidas durante el simulacro:**
  1. `wrangler d1 export --table ...` emitía las tablas en orden `rowid` de `sqlite_master` (`account` y `media` antes que `user`), omitía los 22 índices secundarios (`media_user_sha`, `user_email_unique`, etc.) y dejaba fuera el DDL vacío de `session`/`verification` y `media_fts`, provocando `no such table: main.user` al importar en D1 remoto (`PRAGMA foreign_keys = ON`). Se corrigió de raíz con `scripts/export-d1-backup.mjs` + `scripts/lib/d1-backup.mjs` (orden topológico padre → hijo, índices, tablas efímeras vacías, `media_fts` y triggers en un solo archivo SQL) y tests en `scripts/d1-backup.test.mjs`.
  2. Se actualizaron los pasos 2 y 5 de este runbook para reflejar las restricciones reales del autorizador remoto de D1 (`PRAGMA foreign_key_check` remoto + `PRAGMA integrity_check` local y consulta escalar sin exceder el tope de 10 `UNION ALL`).
