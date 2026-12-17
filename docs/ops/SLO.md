# SLOs y alertas (Plan v2 · H2.1)

> Borrador operativo adoptado en H1.7. Los valores se revisan al cerrar cada horizonte.

## Servicios e indicadores

| Servicio | SLI | SLO | Fuente |
| :--- | :--- | :--- | :--- |
| Respaldo | % de assets seleccionados con `state=done/duplicate` en 24 h | ≥ 99 % | cola (SQLite/IndexedDB) + `/v1/stats` |
| API | % de respuestas < 500 en `/v1/*` y `/api/auth/*` | 5xx < 0.5 % | wrangler tail / Sentry |
| Cron | ejecuciones de `runCleanup` con éxito por día | 100 % (1/día) | `system_state.cron_last_run` (H1.7) |
| Recuperación | RTO/RPO del restore drill | RTO < 4 h, RPO < 24 h | informe de drill |

## Alertas mínimas

1. **Cron caído:** `now - cron_last_run > 26 h` → email.
2. **Backup fallido:** el workflow `backup-d1` termina con error o no corre 26 h → email de GitHub.
3. **Backup R2 parcial:** `scripts/backup-r2.mjs` sale con `exit 1` si hay errores o el bucket
   devuelve 0 objetos, y el workflow `backup-r2-verify` lo ejecuta cada lunes con `--verify-sample 25`
   (H1.5). Un `Guard` con secrets ausentes también falla: no puede haber verde sin verificación.
4. **Drift de cuota e invariantes D1/R2:** `node scripts/audit-prod.mjs --check --max-orphans 5`
   en `.github/workflows/cron-heartbeat.yml` (cada 6 h y tras el cron diario) falla con `exit 1` si
   `drift_bytes != 0`, si hay duplicados `sha256` por usuario, `date_group` inconsistente, backlog
   vencido sin purgar (>50 h) o huérfanos en R2 por encima del umbral.
5. **5xx:** `node scripts/check-worker-5xx.mjs --window-minutes 360 --require-analytics` en
   `.github/workflows/cron-heartbeat.yml` verifica `/health` y `/version` en vivo y consulta
   `workersInvocationsAdaptive` (GraphQL Analytics de Cloudflare), fallando si la tasa de errores
   supera 0.5 % (con muestra ≥ 20 requests) o ≥ 5 errores absolutos.

## Estado actual (2026-12-15)

- **Restore drill remoto ejecutado y firmado** ([`RESTORE_DRILL.md`](RESTORE_DRILL.md)):
  `r2://photos-backups/d1/d1-2026-12-15T02-42-12Z.sql` → `photos-db-restore` en **10 s** (RTO < 4 h
  cumplido), paridad 16/16 en tablas, 22 índices, 4 triggers y `media_fts`.
- **Heartbeat y deriva verificados contra producción:** `node scripts/audit-prod.mjs --check` en verde
  (`cron_last_run` `ok=true`, `drift_bytes=0` en los 3 usuarios).
- **Sonda 5xx activa:** `scripts/check-worker-5xx.mjs` y `scripts/lib/ops-alerts.mjs` cubiertos por
  tests unitarios (`scripts/ops-alerts.test.mjs` en `pnpm test:pipeline`); pendiente configurar los
  secrets `CLOUDFLARE_API_TOKEN` (`D1:Edit`, `Workers R2 Storage:Edit`, `Account Analytics:Read`),
  `CLOUDFLARE_ACCOUNT_ID` y `R2_*` en GitHub Actions para la ejecución programada en CI.
