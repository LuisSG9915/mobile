import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  evaluateAuditReport,
  evaluateCronHeartbeat,
  evaluateWorker5xxSlo,
} from "./lib/ops-alerts.mjs";

describe("ops-alerts evaluators", () => {
  const NOW = 1_800_000_000_000;

  it("acepta un cron_last_run fresco con ok=true y rechaza vencido o fallido", () => {
    const fresh = evaluateCronHeartbeat(
      JSON.stringify({ ok: true, finishedAt: NOW - 2 * 3_600_000 }),
      { now: NOW },
    );
    assert.equal(fresh.ok, true);

    const stale = evaluateCronHeartbeat(
      JSON.stringify({ ok: true, finishedAt: NOW - 27 * 3_600_000 }),
      { now: NOW },
    );
    assert.equal(stale.ok, false);
    assert.match(stale.failures[0], /27\.0 h/);

    const failed = evaluateCronHeartbeat(
      JSON.stringify({ ok: false, finishedAt: null, startedAt: NOW - 1_000 }),
      { now: NOW },
    );
    assert.equal(failed.ok, false);
    assert.match(failed.failures[0], /error o quedó inconclusa/);
  });

  it("detecta deriva de cuota, duplicados sha256, backlog vencido y huérfanos R2", () => {
    const clean = evaluateAuditReport(
      {
        stats_drift: [{ user_id: "u12345678", drift_bytes: 0, media_count: 10, actual_count: 10 }],
        dup_sha_same_user: [],
        date_group_mismatch: [{ c: 0 }],
        pending_backlog: [{ stale_pending: 0, oldest_created: null }],
        r2: { skipped: "sin credenciales" },
      },
      { now: NOW },
    );
    assert.equal(clean.ok, true);

    const dirty = evaluateAuditReport(
      {
        stats_drift: [
          { user_id: "u12345678", drift_bytes: 4096, media_count: 10, actual_count: 9 },
        ],
        dup_sha_same_user: [{ user_id: "u1", sha256: "abc", c: 2 }],
        date_group_mismatch: [{ c: 1 }],
        pending_backlog: [{ stale_pending: 3, oldest_created: NOW - 60 * 3_600_000 }],
        r2: { objects: 10, bytes: 1000, orphans: [{ key: "k1", size: 50 }], orphanBytes: 50 },
      },
      { now: NOW, maxOrphans: 0 },
    );
    assert.equal(dirty.ok, false);
    assert.equal(dirty.failures.length, 5);
  });

  it("evalúa el SLO de 5xx (<0.5%) ignorando ruido con muestra muy baja pero frenando picos reales", () => {
    const ok = evaluateWorker5xxSlo([{ sum: { requests: 1000, errors: 2 } }]);
    assert.equal(ok.ok, true);

    // 1 error en 5 requests nocturnos no despierta on-call (< minRequests y < minAbsoluteErrors)
    const lowTrafficNoise = evaluateWorker5xxSlo([{ sum: { requests: 5, errors: 1 } }]);
    assert.equal(lowTrafficNoise.ok, true);

    // >0.5% con tráfico suficiente dispara alerta
    const highRate = evaluateWorker5xxSlo([{ sum: { requests: 200, errors: 3 } }]);
    assert.equal(highRate.ok, false);
    assert.match(highRate.failures[0], /supera el SLO/);

    // >=5 errores absolutos aunque haya pocas requests dispara alerta
    const burstErrors = evaluateWorker5xxSlo([{ sum: { requests: 8, errors: 5 } }]);
    assert.equal(burstErrors.ok, false);
    assert.match(burstErrors.failures[0], /tope absoluto/);
  });
});
