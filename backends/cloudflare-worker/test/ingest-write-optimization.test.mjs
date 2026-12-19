import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { sha256Hex } from '../src/auth.js';
import { handleRequest } from '../src/index.js';
import { D1DatabaseShim, createTestEnv } from './d1-shim.mjs';

const BASE_URL = 'https://quota.example.com';
const HOUR_MS = 3600000;
const T0_MS = 1796832000000; // 2026-12-10T00:00:00+08:00

/**
 * Wraps D1DatabaseShim to record every executed write SQL statement (INSERT/UPDATE/DELETE)
 * across both standalone .run() calls and db.batch() calls.
 */
function instrumentDbWrites(db) {
  const writes = [];
  const recordIfWrite = (sql) => {
    const trimmed = String(sql || '').trim();
    if (/^(INSERT|UPDATE|DELETE)\b/i.test(trimmed)) {
      writes.push(trimmed);
    }
  };

  const origPrepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const stmt = origPrepare(sql);
    const wrapStmt = (s) => {
      const origBind = s.bind.bind(s);
      const origRun = s.run.bind(s);
      s.bind = (...params) => wrapStmt(origBind(...params));
      s.run = async () => {
        recordIfWrite(s._sql);
        return origRun();
      };
      return s;
    };
    return wrapStmt(stmt);
  };

  const origBatch = db.batch.bind(db);
  db.batch = async (statements) => {
    for (const s of statements) {
      recordIfWrite(s._sql);
    }
    return origBatch(statements);
  };

  return {
    writes,
    reset() {
      writes.length = 0;
    },
    countMatching(regex) {
      return writes.filter((sql) => regex.test(sql)).length;
    },
  };
}

async function seedMember(env, { memberId, displayName, token }) {
  const hash = await sha256Hex(token);
  await env.DB.prepare(
    `INSERT INTO members (member_id, display_name, avatar_color, quota_shares, ingest_token_hash, active, created_at, updated_at)
     VALUES (?, ?, '#3b82f6', 5, ?, 1, ?, ?)`,
  )
    .bind(memberId, displayName, hash, T0_MS, T0_MS)
    .run();
}

async function postIngest(env, token, body, nowMs) {
  const req = new Request(`${BASE_URL}/api/v1/ingest`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const res = await handleRequest(req, env, null, { nowMs });
  return { res, json: await res.json() };
}

function makeHour(offsetHours, models) {
  const bucketStartMs = T0_MS + offsetHours * HOUR_MS;
  const d = new Date(bucketStartMs + 8 * HOUR_MS);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const reportDate = `${yyyy}-${mm}-${dd}`;
  const bucketHour = `${reportDate} ${hh}:00`;

  const totals = {
    calls: 0,
    sessions: models.length > 0 ? 1 : 0,
    input_tokens: 0,
    cache_read_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    total_tokens: 0,
    cost_usd: 0,
    saved_cost_usd: 0,
    unpriced_calls: 0,
  };
  for (const m of models) {
    totals.calls += m.calls;
    totals.input_tokens += m.input_tokens;
    totals.cache_read_tokens += m.cache_read_tokens;
    totals.output_tokens += m.output_tokens;
    totals.thinking_tokens += m.thinking_tokens;
    totals.total_tokens += m.total_tokens;
    totals.cost_usd = Math.round((totals.cost_usd + m.cost_usd) * 1e6) / 1e6;
    totals.saved_cost_usd = Math.round((totals.saved_cost_usd + m.saved_cost_usd) * 1e6) / 1e6;
    totals.unpriced_calls += m.unpriced_calls;
  }

  return {
    bucket_hour: bucketHour,
    bucket_start_ms: bucketStartMs,
    report_date: reportDate,
    totals,
    models,
  };
}

function makeModel(modelId, poolKey, calls, costUsd) {
  return {
    model_id: modelId,
    model_short: modelId,
    pool_key: poolKey,
    calls,
    input_tokens: calls * 1000,
    cache_read_tokens: calls * 5000,
    output_tokens: calls * 500,
    thinking_tokens: calls * 100,
    total_tokens: calls * 6500,
    cost_usd: costUsd,
    saved_cost_usd: Math.round(costUsd * 2 * 1e6) / 1e6,
    unpriced_calls: 0,
  };
}

function makeBasePayload(hourly, quotaSnapshot = null, sentAtMs = T0_MS + 20 * HOUR_MS) {
  return {
    schema_version: 1,
    sent_at_ms: sentAtMs,
    device: {
      device_id: 'win-opt-01',
      device_label: 'Opt-PC',
      os: 'win32',
      is_ephemeral: false,
      account_mode: 'verified_account',
      collector_version: '1.4.1',
      usage_monitor_version: '2.1.0',
      sync_status: 'ok',
      sync_note: null,
    },
    hourly,
    quota_snapshot: quotaSnapshot,
  };
}

describe('Ingest Diff-Skip & Surgical D1 Write Conservation', () => {
  it('skips all hourly & model writes on unchanged rolling-window replays while preserving device heartbeat', async () => {
    const db = new D1DatabaseShim();
    const spy = instrumentDbWrites(db);
    const env = createTestEnv({ DB: db });
    try {
      await seedMember(env, { memberId: 'alice', displayName: 'Alice', token: 'tok_alice' });

      const hours = [];
      for (let h = 1; h <= 10; h += 1) {
        hours.push(
          makeHour(h, [
            makeModel('gemini-4-neon-high', 'gemini', h, Number((h * 0.12).toFixed(4))),
            makeModel('claude-sonnet-4-6', 'claude_gpt', h * 2, Number((h * 0.25).toFixed(4))),
          ]),
        );
      }

      const t1 = T0_MS + 12 * HOUR_MS;
      spy.reset();
      const first = await postIngest(env, 'tok_alice', makeBasePayload(hours, null, t1), t1);
      assert.equal(first.res.status, 200);
      assert.equal(first.json.hours_upserted, 10);
      assert.equal(first.json.models_upserted, 20);
      assert.equal(spy.countMatching(/INSERT INTO devices\b/i), 1);
      assert.equal(spy.countMatching(/INSERT INTO device_hourly_usage\b/i), 10);
      assert.equal(spy.countMatching(/INSERT INTO device_hourly_models\b/i), 20);
      assert.equal(spy.countMatching(/DELETE FROM device_hourly_models\b/i), 0);

      // Replay the exact same 10-hour rolling window 10 minutes later
      const t2 = t1 + 600_000;
      spy.reset();
      const replay = await postIngest(env, 'tok_alice', makeBasePayload(hours, null, t2), t2);
      assert.equal(replay.res.status, 200);
      assert.equal(replay.json.hours_upserted, 0);
      assert.equal(replay.json.models_upserted, 0);
      // Only the 1 devices heartbeat write should execute!
      assert.equal(spy.writes.length, 1);
      assert.equal(spy.countMatching(/INSERT INTO devices\b/i), 1);

      // Verify updated_at on unchanged historical rows remained at t1
      const storedUsage = await db
        .prepare('SELECT updated_at FROM device_hourly_usage WHERE member_id = ? AND bucket_start_ms = ?')
        .bind('alice', T0_MS + 5 * HOUR_MS)
        .first();
      assert.equal(Number(storedUsage.updated_at), t1);

      // Verify device heartbeat last_seen_at advanced to t2
      const storedDevice = await db
        .prepare('SELECT last_seen_at FROM devices WHERE member_id = ? AND device_id = ?')
        .bind('alice', 'win-opt-01')
        .first();
      assert.equal(Number(storedDevice.last_seen_at), t2);
    } finally {
      db.close();
    }
  });

  it('writes only the changed hour & changed model (omitting indexed columns in DO UPDATE) and surgically handles added/removed models', async () => {
    const db = new D1DatabaseShim();
    const spy = instrumentDbWrites(db);
    const env = createTestEnv({ DB: db });
    try {
      await seedMember(env, { memberId: 'bob', displayName: 'Bob', token: 'tok_bob' });

      const h1 = makeHour(1, [
        makeModel('gemini-4-neon-high', 'gemini', 5, 0.5),
        makeModel('claude-sonnet-4-6', 'claude_gpt', 4, 0.8),
      ]);
      const h2 = makeHour(2, [
        makeModel('gemini-4-neon-high', 'gemini', 3, 0.3),
        makeModel('claude-sonnet-4-6', 'claude_gpt', 2, 0.4),
      ]);

      const t1 = T0_MS + 3 * HOUR_MS;
      await postIngest(env, 'tok_bob', makeBasePayload([h1, h2], null, t1), t1);

      // Step 2: h1 unchanged; in h2 ONLY claude-sonnet-4-6 grew (gemini-4-neon-high unchanged!)
      const h2Updated = makeHour(2, [
        makeModel('gemini-4-neon-high', 'gemini', 3, 0.3), // identical
        makeModel('claude-sonnet-4-6', 'claude_gpt', 7, 1.4), // changed
      ]);
      const t2 = t1 + 600_000;
      spy.reset();
      const upd = await postIngest(env, 'tok_bob', makeBasePayload([h1, h2Updated], null, t2), t2);
      assert.equal(upd.res.status, 200);
      assert.equal(upd.json.hours_upserted, 1);
      assert.equal(upd.json.models_upserted, 1);
      assert.equal(spy.countMatching(/INSERT INTO device_hourly_usage\b/i), 1);
      assert.equal(spy.countMatching(/INSERT INTO device_hourly_models\b/i), 1);
      assert.equal(spy.countMatching(/DELETE FROM device_hourly_models\b/i), 0);

      // Verify in-place DO UPDATE omitted indexed columns (report_date / pool_key)
      const usageSql = spy.writes.find((s) => /INSERT INTO device_hourly_usage\b/i.test(s));
      const modelSql = spy.writes.find((s) => /INSERT INTO device_hourly_models\b/i.test(s));
      assert.ok(!/DO UPDATE SET[\s\S]*report_date\s*=/i.test(usageSql));
      assert.ok(!/DO UPDATE SET[\s\S]*report_date\s*=/i.test(modelSql));
      assert.ok(!/DO UPDATE SET[\s\S]*pool_key\s*=/i.test(modelSql));

      // Step 3: In h2, add a 3rd model and remove claude-sonnet-4-6 while keeping gemini-4-neon-high unchanged
      const h2Surgical = makeHour(2, [
        makeModel('gemini-4-neon-high', 'gemini', 3, 0.3), // unchanged -> 0 writes
        makeModel('gemini-4-carbon-high', 'gemini', 1, 0.9), // newly added -> 1 insert
      ]);
      const t3 = t2 + 600_000;
      spy.reset();
      const surgical = await postIngest(env, 'tok_bob', makeBasePayload([h1, h2Surgical], null, t3), t3);
      assert.equal(surgical.res.status, 200);
      assert.equal(surgical.json.hours_upserted, 1);
      assert.equal(surgical.json.models_upserted, 1);
      assert.equal(spy.countMatching(/DELETE FROM device_hourly_models[\s\S]*AND model_id = \?/i), 1);
      assert.equal(spy.countMatching(/INSERT INTO device_hourly_models\b/i), 1);

      // Verify exact surviving models in DB for h2
      const rowsRes = await db
        .prepare(
          `SELECT model_id, calls, cost_usd, updated_at
           FROM device_hourly_models
           WHERE member_id = ? AND bucket_start_ms = ?
           ORDER BY model_id ASC`,
        )
        .bind('bob', h2.bucket_start_ms)
        .all();
      assert.deepEqual(
        rowsRes.results.map((r) => ({ model_id: r.model_id, calls: r.calls, cost_usd: r.cost_usd })),
        [
          { model_id: 'gemini-4-carbon-high', calls: 1, cost_usd: 0.9 },
          { model_id: 'gemini-4-neon-high', calls: 3, cost_usd: 0.3 },
        ],
      );
      // Unchanged sibling model kept its original t1 updated_at!
      const neonRow = rowsRes.results.find((r) => r.model_id === 'gemini-4-neon-high');
      assert.equal(Number(neonRow.updated_at), t1);
    } finally {
      db.close();
    }
  });

  it('skips unchanged quota snapshots and throttles unchanged model multiplier heartbeats to 6h while applying immediate value changes', async () => {
    const db = new D1DatabaseShim();
    const spy = instrumentDbWrites(db);
    const env = createTestEnv({ DB: db });
    try {
      await seedMember(env, { memberId: 'carol', displayName: 'Carol', token: 'tok_carol' });

      const t1 = T0_MS + 10 * HOUR_MS;
      const makeQuota = (observedAtMs, { samples = 25, multiplier = 3, remWeekly = 80 } = {}) => ({
        observed_at_ms: observedAtMs,
        is_stale: false,
        tier: { tier_id: 'ultra', tier_name: 'Ultra', tier_multiplier: 20, plan_name: 'Google AI Ultra' },
        pools: [
          {
            pool_key: 'gemini',
            remaining_5h_pct: 90,
            reset_5h_ms: t1 + 4 * HOUR_MS,
            remaining_weekly_pct: remWeekly,
            reset_weekly_ms: t1 + 5 * 24 * HOUR_MS,
            rate_estimate: {
              eq_full_5h_usd: 600,
              eq_full_weekly_usd: 2400,
              samples_5h: 30,
              samples_weekly: 30,
              source_5h: 'calibrated',
              source_weekly: 'calibrated',
              model_multipliers: [
                { series_key: 'gemini-4-carbon', model_label: 'Gemini 4 Carbon', multiplier, samples },
              ],
            },
          },
        ],
      });

      // 1. Initial ingest writes quota + capacity + device multiplier + median weight
      spy.reset();
      const r1 = await postIngest(env, 'tok_carol', makeBasePayload([], makeQuota(t1), t1), t1);
      assert.equal(r1.res.status, 200);
      assert.deepEqual(r1.json.pools_updated, ['gemini']);
      assert.equal(spy.countMatching(/INSERT INTO member_quota_snapshots\b/i), 1);
      assert.equal(spy.countMatching(/INSERT INTO shared_quota_state\b/i), 1);
      assert.equal(spy.countMatching(/INSERT INTO pool_capacity_state\b/i), 1);
      assert.equal(spy.countMatching(/INSERT INTO device_model_multipliers\b/i), 1);
      assert.equal(spy.countMatching(/INSERT INTO model_quota_weights\b/i), 1);

      // 2. Exact replay (same observed_at_ms & values) writes ONLY devices heartbeat (0 quota/weight writes)
      const t2 = t1 + 600_000;
      spy.reset();
      const r2 = await postIngest(env, 'tok_carol', makeBasePayload([], makeQuota(t1), t2), t2);
      assert.equal(r2.res.status, 200);
      assert.deepEqual(r2.json.pools_updated, []);
      assert.equal(spy.writes.length, 1);
      assert.equal(spy.countMatching(/INSERT INTO devices\b/i), 1);

      // 3. 10 minutes later with newer observed_at_ms but IDENTICAL multiplier & samples:
      //    quota updates, but device_model_multipliers & model_quota_weights skip redundant rewrites!
      spy.reset();
      const r3 = await postIngest(env, 'tok_carol', makeBasePayload([], makeQuota(t2), t2), t2);
      assert.equal(r3.res.status, 200);
      assert.deepEqual(r3.json.pools_updated, ['gemini']);
      assert.equal(spy.countMatching(/INSERT INTO device_model_multipliers\b/i), 0);
      assert.equal(spy.countMatching(/INSERT INTO model_quota_weights\b/i), 0);

      // 4. Samples change 10 minutes later -> immediately writes multiplier & weight
      const t4 = t2 + 600_000;
      spy.reset();
      const r4 = await postIngest(
        env,
        'tok_carol',
        makeBasePayload([], makeQuota(t4, { samples: 28 }), t4),
        t4,
      );
      assert.equal(r4.res.status, 200);
      assert.equal(spy.countMatching(/INSERT INTO device_model_multipliers\b/i), 1);
      assert.equal(spy.countMatching(/INSERT INTO model_quota_weights\b/i), 1);

      // 5. After 6h heartbeat window passes with unchanged multiplier & samples -> refreshes observed_at_ms
      const t5 = t4 + 6 * HOUR_MS + 60_000;
      spy.reset();
      const r5 = await postIngest(
        env,
        'tok_carol',
        makeBasePayload([], makeQuota(t5, { samples: 28 }), t5),
        t5,
      );
      assert.equal(r5.res.status, 200);
      assert.equal(spy.countMatching(/INSERT INTO device_model_multipliers\b/i), 1);
      assert.equal(spy.countMatching(/INSERT INTO model_quota_weights\b/i), 1);
    } finally {
      db.close();
    }
  });
});
