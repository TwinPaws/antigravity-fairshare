import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { sha256Hex } from '../src/auth.js';
import { handleRequest } from '../src/index.js';
import { computeMedian, resolveModelSeriesKey } from '../src/utils.js';
import { D1DatabaseShim, createTestEnv } from './d1-shim.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_003_PATH = path.resolve(__dirname, '..', 'migrations', '003_model_quota_weights.sql');
const BASE_URL = 'https://quota.example.com';
const T0_MS = 1796832000000; // 2026-12-10T00:00:00+08:00
const HOUR_MS = 3600000;
const DAY_MS = 86400000;

async function callApi(env, urlPath, { method = 'GET', headers = {}, body = undefined, nowMs = T0_MS + 3600000 } = {}) {
  const init = {
    method,
    headers: { ...headers },
  };
  if (body !== undefined) {
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
    if (!init.headers['Content-Type']) {
      init.headers['Content-Type'] = 'application/json';
    }
  }
  const req = new Request(`${BASE_URL}${urlPath}`, init);
  const res = await handleRequest(req, env, null, { nowMs });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { res, text, json };
}

async function seedMember(env, { memberId, displayName, color = '#3b82f6', token, quotaShares = 5, active = 1 }) {
  const hash = await sha256Hex(token);
  await env.DB.prepare(
    `INSERT INTO members (member_id, display_name, avatar_color, quota_shares, ingest_token_hash, active, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(memberId, displayName, color, quotaShares, hash, active, T0_MS, T0_MS)
    .run();
}

function makeIngestBody(overrides = {}) {
  return {
    schema_version: 1,
    sent_at_ms: T0_MS + 2 * HOUR_MS,
    device: {
      device_id: 'dev-01',
      device_label: 'PC-01',
      os: 'win32',
      is_ephemeral: false,
      account_mode: 'verified_account',
      collector_version: '1.4.0',
      usage_monitor_version: '2.1.0',
      sync_status: 'ok',
      sync_note: null,
      ...(overrides.device || {}),
    },
    hourly: overrides.hourly !== undefined ? overrides.hourly : [],
    ...(overrides.quota_snapshot !== undefined ? { quota_snapshot: overrides.quota_snapshot } : {}),
  };
}

describe('resolveModelSeriesKey & computeMedian Pure Helpers', () => {
  it('normalizes human labels, model_ids, orchestrator aliases, and tier suffixes identically to collector contract', () => {
    const cases = [
      ['Gemini 4 Carbon', 'gemini-4-carbon'],
      ['Gemini 4 Carbon (High)', 'gemini-4-carbon'],
      ['Gemini 4 Carbon (Extra Low)', 'gemini-4-carbon'],
      ['Gemini 4 Carbon (Thinking)', 'gemini-4-carbon'],
      ['gemini-4-carbon-medium', 'gemini-4-carbon'],
      ['gemini-4-carbon-extra-low', 'gemini-4-carbon'],
      ['gemini-4-carbon-xhigh', 'gemini-4-carbon'],
      ['gemini-4-carbon-worker-agy', 'gemini-4-carbon'],
      ['Claude Opus 5.5', 'claude-opus-5-5'],
      ['claude-opus-5-5-high', 'claude-opus-5-5'],
      ['Claude Sonnet 5.5 (Thinking)', 'claude-sonnet-5-5'],
      ['Orchestrator (Carbon)', 'orchestrator-carbon'],
      ['Orchestrator (Carbon) (High)', 'orchestrator-carbon'],
      ['gemini-pro-orchestrator', 'orchestrator-carbon'],
      ['gemini-pro-orchestrator-neon', 'orchestrator-neon'],
      ['gemini-pro-orchestrator-argon', 'orchestrator-argon'],
      ['Gemini Helium', 'gemini-4-helium'],
      ['Gemini Helium (High)', 'gemini-4-helium'],
      ['gemini-helium-high', 'gemini-4-helium'],
      ['gemini-4-helium-max', 'gemini-4-helium'],
      ['Claude Fable 5.2 (Max)', 'claude-fable-5-2'],
      ['claude-fable-5-2-max', 'claude-fable-5-2'],
      ['Orchestrator (Opus 5.5)', 'orchestrator-opus-5-5'],
      ['orchestrator-claude-opus-5-5', 'orchestrator-opus-5-5'],
      ['claude-opus-5-5-orchestrator', 'orchestrator-opus-5-5'],
      ['gemini-4-hydrogen-tiered-high', 'gemini-4-hydrogen'],
      ['ab-high', 'ab-high'], // stripped len < 3 must be preserved
      ['   ', ''],
      [null, ''],
    ];
    for (const [input, expected] of cases) {
      assert.equal(resolveModelSeriesKey(input), expected, `Expected resolveModelSeriesKey(${JSON.stringify(input)}) === ${expected}`);
    }

    assert.equal(computeMedian([3, 3, 3.2]), 3);
    assert.equal(computeMedian([2, 3]), 2.5);
    assert.equal(computeMedian([1, 3, 3, 4]), 3);
    assert.equal(computeMedian([]), null);
  });
});

describe('Production Replay: Gemini Carbon 3x Weighted Quota Conservation', () => {
  it('reduces Gemini unattributed gap from 10.05% to 0.36% after Carbon=3, Neon=1 multipliers arrive while keeping 1x API cost intact', async () => {
    const env = createTestEnv();
    try {
      // Single 20x member (or 10x+10x; here 2 active members 10x each -> 50% = $1200 allowance each)
      await seedMember(env, { memberId: 'owner', displayName: 'Owner', token: 'tok_owner', quotaShares: 10 });
      await seedMember(env, { memberId: 'partner', displayName: 'Partner', token: 'tok_partner', quotaShares: 10 });

      const h10 = T0_MS + 10 * HOUR_MS;
      const nowMs = h10 + 1800_000;
      const weeklyResetMs = T0_MS + 7 * DAY_MS;

      // Step 1: Ingest usage (Neon $470.46 + Carbon $116.33 = $586.79) + official 65.5% remaining (34.5% used = $828)
      // WITHOUT model_multipliers yet (legacy 1.3.1 client style)
      const ingest1 = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: { Authorization: 'Bearer tok_owner' },
        nowMs,
        body: makeIngestBody({
          device: { device_id: 'owner-pc', device_label: 'Owner-PC', os: 'win32', collector_version: '1.3.1' },
          hourly: [
            {
              bucket_hour: '2026-12-10 10:00',
              bucket_start_ms: h10,
              report_date: '2026-12-10',
              totals: {
                calls: 200,
                sessions: 10,
                input_tokens: 1000000,
                cache_read_tokens: 5000000,
                output_tokens: 500000,
                thinking_tokens: 100000,
                total_tokens: 6500000,
                cost_usd: 586.79,
                saved_cost_usd: 120.0,
                unpriced_calls: 0,
              },
              models: [
                {
                  model_id: 'gemini-4-neon-high',
                  model_short: 'neon-4-high',
                  pool_key: 'gemini',
                  calls: 150,
                  input_tokens: 800000,
                  cache_read_tokens: 4000000,
                  output_tokens: 400000,
                  thinking_tokens: 50000,
                  total_tokens: 5200000,
                  cost_usd: 470.46,
                  saved_cost_usd: 90.0,
                  unpriced_calls: 0,
                },
                {
                  model_id: 'gemini-4-carbon-high',
                  model_short: 'carbon-4-high',
                  pool_key: 'gemini',
                  calls: 50,
                  input_tokens: 200000,
                  cache_read_tokens: 1000000,
                  output_tokens: 100000,
                  thinking_tokens: 50000,
                  total_tokens: 1300000,
                  cost_usd: 116.33,
                  saved_cost_usd: 30.0,
                  unpriced_calls: 0,
                },
              ],
            },
          ],
          quota_snapshot: {
            observed_at_ms: nowMs - 60_000,
            is_stale: false,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 80,
                reset_5h_ms: nowMs + 3 * HOUR_MS,
                remaining_weekly_pct: 65.5, // official_used_pct = 34.5% ($828 of $2400)
                reset_weekly_ms: weeklyResetMs,
                rate_estimate: {
                  eq_full_5h_usd: 600,
                  eq_full_weekly_usd: 2400,
                  samples_5h: 30,
                  samples_weekly: 30,
                  source_5h: 'calibrated',
                  source_weekly: 'calibrated',
                },
              },
            ],
          },
        }),
      });
      assert.equal(ingest1.res.status, 200);

      // Before multipliers: attributed = 586.79 / 2400 = 24.45%, unattributed = 34.5 - 24.45 = 10.05%
      const viewerAuth = { Authorization: `Bearer ${env.FAMILY_VIEWER_TOKEN}` };
      const before = await callApi(env, '/api/v1/dashboard/summary?range=cycle&pool=gemini', {
        headers: viewerAuth,
        nowMs,
      });
      assert.equal(before.res.status, 200);
      assert.equal(before.json.kpis.cost_usd, 586.79);
      assert.equal(before.json.kpis.quota_cost_usd, 586.79);
      const gemBefore = before.json.quota_allocation.pools[0];
      assert.equal(gemBefore.eq_full_usd, 2400);
      assert.equal(gemBefore.official_used_pct, 34.5);
      assert.equal(gemBefore.attributed_used_pct, 24.45);
      assert.equal(gemBefore.unattributed_used_pct, 10.05);
      assert.equal(gemBefore.is_partial_range, false);

      // Step 2: Report model_multipliers ONLY (Carbon = 3, Neon = 1) — verifies multiplier-only rate_estimate works
      const t2 = nowMs + 60_000;
      const ingest2 = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: { Authorization: 'Bearer tok_owner' },
        nowMs: t2,
        body: makeIngestBody({
          device: { device_id: 'owner-pc', device_label: 'Owner-PC', os: 'win32', collector_version: '1.4.0' },
          hourly: [],
          quota_snapshot: {
            observed_at_ms: t2 - 10_000,
            is_stale: false,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 80,
                reset_5h_ms: t2 + 3 * HOUR_MS,
                remaining_weekly_pct: 65.5,
                reset_weekly_ms: weeklyResetMs,
                rate_estimate: {
                  eq_full_5h_usd: null,
                  eq_full_weekly_usd: null,
                  model_multipliers: [
                    { series_key: 'gemini-4-carbon', model_label: 'Gemini 4 Carbon', multiplier: 3, samples: 25 },
                    { series_key: 'gemini-4-neon', model_label: 'Gemini 4 Neon', multiplier: 1, samples: 40 },
                  ],
                },
              },
            ],
          },
        }),
      });
      assert.equal(ingest2.res.status, 200);

      // After multipliers:
      //  Neon: $470.46 * 1 = $470.46
      //  Carbon: $116.33 * 3 = $348.99
      //  Total quota USD = $819.45 -> attributed = 34.14%, unattributed = 0.36% (~$8.55)!
      const after = await callApi(env, '/api/v1/dashboard/summary?range=cycle&pool=gemini', {
        headers: viewerAuth,
        nowMs: t2,
      });
      assert.equal(after.res.status, 200);
      // 1x raw API cost preserved everywhere!
      assert.equal(after.json.kpis.cost_usd, 586.79);
      assert.equal(after.json.kpis.quota_cost_usd, 819.45);
      const ownerSummary = after.json.members.find((m) => m.member_id === 'owner');
      assert.equal(ownerSummary.cost_usd, 586.79);
      assert.equal(after.json.trend.buckets.reduce((s, b) => s + b.cost_usd, 0), 586.79);

      const carbonModel = after.json.models.find((m) => m.model_id === 'gemini-4-carbon-high');
      assert.equal(carbonModel.series_key, 'gemini-4-carbon');
      assert.equal(carbonModel.quota_multiplier, 3);
      assert.equal(carbonModel.cost_usd, 116.33);
      assert.equal(carbonModel.quota_cost_usd, 348.99);

      const neonModel = after.json.models.find((m) => m.model_id === 'gemini-4-neon-high');
      assert.equal(neonModel.series_key, 'gemini-4-neon');
      assert.equal(neonModel.quota_multiplier, 1);
      assert.equal(neonModel.cost_usd, 470.46);
      assert.equal(neonModel.quota_cost_usd, 470.46);

      const gemAfter = after.json.quota_allocation.pools[0];
      assert.equal(gemAfter.eq_full_usd, 2400); // preserved calibrated capacity
      assert.equal(gemAfter.total_cost_usd, 819.45);
      assert.equal(gemAfter.total_quota_usd, 819.45);
      assert.equal(gemAfter.total_raw_api_cost_usd, 586.79);
      assert.equal(gemAfter.attributed_used_pct, 34.14);
      assert.equal(gemAfter.unattributed_used_pct, 0.36);

      const ownerAlloc = gemAfter.members.find((m) => m.member_id === 'owner');
      assert.equal(ownerAlloc.used_cost_usd, 819.45);
      assert.equal(ownerAlloc.used_quota_usd, 819.45);
      assert.equal(ownerAlloc.raw_api_cost_usd, 586.79);
      assert.equal(ownerAlloc.used_pool_pct, 34.14);
      assert.equal(ownerAlloc.allowance_usd, 1200);
      assert.equal(ownerAlloc.remaining_usd, 380.55); // 1200 - 819.45
      assert.equal(ownerAlloc.used_of_allowance_pct, 68.29); // 819.45 / 1200
      assert.equal(ownerAlloc.status, 'ok');

      assert.equal(gemAfter.model_weights.length, 2);
      const carbonWeight = gemAfter.model_weights.find((w) => w.series_key === 'gemini-4-carbon');
      assert.equal(carbonWeight.effective_multiplier, 3);
      assert.equal(carbonWeight.auto_multiplier, 3);
      assert.equal(carbonWeight.override_multiplier, null);
      assert.equal(carbonWeight.source, 'calibrated');
      assert.equal(carbonWeight.auto_samples, 25);
      assert.equal(carbonWeight.auto_device_count, 1);
    } finally {
      env.DB.close();
    }
  });
});

describe('Cross-Device Median, Stale/Future Guards & 7-Day Window', () => {
  it('computes exact cross-device median [3, 3, 3.2] -> 3, ignores stale/low-sample/out-of-range/older reports, and preserves admin overrides', async () => {
    const env = createTestEnv();
    try {
      await seedMember(env, { memberId: 'm1', displayName: 'M1', token: 'tok_1' });
      await seedMember(env, { memberId: 'm2', displayName: 'M2', token: 'tok_2' });
      await seedMember(env, { memberId: 'm3', displayName: 'M3', token: 'tok_3' });

      const t1 = T0_MS + 10 * HOUR_MS;
      const reportMult = async (token, deviceId, observedAtMs, nowMs, multipliers, isStale = false) =>
        callApi(env, '/api/v1/ingest', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
          nowMs,
          body: makeIngestBody({
            device: { device_id: deviceId, device_label: deviceId, os: 'win32' },
            quota_snapshot: {
              observed_at_ms: observedAtMs,
              is_stale: isStale,
              pools: [
                {
                  pool_key: 'gemini',
                  remaining_5h_pct: 90,
                  remaining_weekly_pct: 90,
                  rate_estimate: { model_multipliers: multipliers },
                },
              ],
            },
          }),
        });

      // 3 devices report Carbon = [3, 3, 3.2] -> median MUST be 3, samples = 10+20+15 = 45, device_count = 3
      await reportMult('tok_1', 'dev-a', t1, t1, [
        { model_label: 'Gemini 4 Carbon (High)', multiplier: 3.0, samples: 10 },
        { model_label: 'Low Sample Model', multiplier: 5.0, samples: 4 }, // < 5 ignored
        { model_label: 'Huge Mult Model', multiplier: 25.0, samples: 50 }, // > 20 ignored
      ]);
      await reportMult('tok_2', 'dev-b', t1 + 1000, t1 + 1000, [
        { series_key: 'gemini-4-carbon', model_label: 'Gemini 4 Carbon', multiplier: 3.0, samples: 20 },
      ]);
      await reportMult('tok_3', 'dev-c', t1 + 2000, t1 + 2000, [
        { series_key: 'gemini-4-carbon', model_label: 'Gemini 4 Carbon', multiplier: 3.2, samples: 15 },
      ]);

      // Stale report (multiplier=9) and older report from dev-a (multiplier=8) MUST be ignored
      await reportMult('tok_1', 'dev-stale', t1 + 3000, t1 + 3000, [
        { series_key: 'gemini-4-carbon', model_label: 'Gemini 4 Carbon', multiplier: 9.0, samples: 100 },
      ], true);
      await reportMult('tok_1', 'dev-a', t1 - 5000, t1 + 4000, [
        { series_key: 'gemini-4-carbon', model_label: 'Gemini 4 Carbon', multiplier: 8.0, samples: 100 },
      ]);
      // Future skew (> +15m) MUST be ignored
      await reportMult('tok_1', 'dev-future', t1 + 30 * 60_000, t1 + 4000, [
        { series_key: 'gemini-4-carbon', model_label: 'Gemini 4 Carbon', multiplier: 12.0, samples: 100 },
      ]);

      const adminAuth = { Authorization: `Bearer ${env.FAMILY_ADMIN_TOKEN}` };
      let ov = await callApi(env, '/api/v1/admin/overview', { headers: adminAuth, nowMs: t1 + 5000 });
      assert.equal(ov.res.status, 200);
      assert.equal(ov.json.model_weights.length, 1);
      const cw = ov.json.model_weights[0];
      assert.equal(cw.pool_key, 'gemini');
      assert.equal(cw.series_key, 'gemini-4-carbon');
      assert.equal(cw.auto_multiplier, 3);
      assert.equal(cw.effective_multiplier, 3);
      assert.equal(cw.auto_samples, 45);
      assert.equal(cw.auto_device_count, 3);
      assert.equal(cw.source, 'calibrated');

      // Even count median check: add 4th device reporting 3.5 -> sorted [3, 3, 3.2, 3.5] -> avg(3, 3.2) = 3.1
      await reportMult('tok_1', 'dev-d', t1 + 6000, t1 + 6000, [
        { series_key: 'gemini-4-carbon', model_label: 'Gemini 4 Carbon', multiplier: 3.5, samples: 10 },
      ]);
      ov = await callApi(env, '/api/v1/admin/overview', { headers: adminAuth, nowMs: t1 + 6000 });
      assert.equal(ov.json.model_weights[0].auto_multiplier, 3.1);
      assert.equal(ov.json.model_weights[0].auto_device_count, 4);

      // Admin sets manual override 4.0 -> subsequent device ingest MUST NOT overwrite override_multiplier!
      const setOv = await callApi(env, '/api/v1/admin/model-weights', {
        method: 'PUT',
        headers: adminAuth,
        nowMs: t1 + 7000,
        body: { items: [{ pool_key: 'gemini', series_key: 'gemini-4-carbon', override_multiplier: 4.0 }] },
      });
      assert.equal(setOv.res.status, 200);

      // 8 days later: dev-d updates to 2.0 (only dev-d is within 7-day window -> auto becomes 2.0, override stays 4.0!)
      const t8d = t1 + 8 * DAY_MS;
      await reportMult('tok_1', 'dev-d', t8d, t8d, [
        { series_key: 'gemini-4-carbon', model_label: 'Gemini 4 Carbon', multiplier: 2.0, samples: 18 },
      ]);
      ov = await callApi(env, '/api/v1/admin/overview', { headers: adminAuth, nowMs: t8d });
      const cwAfter = ov.json.model_weights[0];
      assert.equal(cwAfter.auto_multiplier, 2);
      assert.equal(cwAfter.auto_device_count, 1);
      assert.equal(cwAfter.auto_samples, 18);
      assert.equal(cwAfter.override_multiplier, 4);
      assert.equal(cwAfter.effective_multiplier, 4);
      assert.equal(cwAfter.source, 'manual_override');
    } finally {
      env.DB.close();
    }
  });
});

describe('Cycle Closure Snapshot Freezing & Undo Rollback', () => {
  it('freezes weights_snapshot_json on manual & auto cycle close so future multiplier changes never rewrite archived history, and clears it on undo', async () => {
    const env = createTestEnv();
    try {
      await seedMember(env, { memberId: 'owner', displayName: 'Owner', token: 'tok_owner', quotaShares: 10 });
      const memAuth = { Authorization: 'Bearer tok_owner' };
      const adminAuth = { Authorization: `Bearer ${env.FAMILY_ADMIN_TOKEN}` };
      const viewerAuth = { Authorization: `Bearer ${env.FAMILY_VIEWER_TOKEN}` };

      const h10 = T0_MS + 10 * HOUR_MS;
      // Cycle #1: Carbon $100 with multiplier = 3 -> quota cost $300 (12.5% of $2400)
      await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: memAuth,
        nowMs: h10 + 1000,
        body: makeIngestBody({
          hourly: [
            {
              bucket_hour: '2026-12-10 10:00',
              bucket_start_ms: h10,
              report_date: '2026-12-10',
              totals: {
                calls: 10, sessions: 1, input_tokens: 1000, cache_read_tokens: 0,
                output_tokens: 500, thinking_tokens: 0, total_tokens: 1500,
                cost_usd: 100, saved_cost_usd: 0, unpriced_calls: 0,
              },
              models: [
                {
                  model_id: 'gemini-4-carbon-high', model_short: 'carbon', pool_key: 'gemini',
                  calls: 10, input_tokens: 1000, cache_read_tokens: 0,
                  output_tokens: 500, thinking_tokens: 0, total_tokens: 1500,
                  cost_usd: 100, saved_cost_usd: 0, unpriced_calls: 0,
                },
              ],
            },
          ],
          quota_snapshot: {
            observed_at_ms: h10 + 500,
            is_stale: false,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 90,
                remaining_weekly_pct: 87.5,
                reset_weekly_ms: T0_MS + 7 * DAY_MS,
                rate_estimate: {
                  model_multipliers: [
                    { series_key: 'gemini-4-carbon', model_label: 'Gemini 4 Carbon', multiplier: 3, samples: 20 },
                  ],
                },
              },
            ],
          },
        }),
      });

      // Manual reset gemini cycle at Day 2 -> freezes Cycle #1 weights_snapshot_json = {"gemini-4-carbon":3}
      const day2 = T0_MS + DAY_MS;
      const resetRes = await callApi(env, '/api/v1/cycles/reset', {
        method: 'POST',
        headers: adminAuth,
        nowMs: day2 + 1000,
        body: { scope: 'pool', pool_key: 'gemini', reset_at_ms: day2, note: 'Close Cycle #1' },
      });
      assert.equal(resetRes.res.status, 200);

      const cycle1Row = await env.DB.prepare(
        `SELECT cycle_id, weights_snapshot_json FROM quota_cycles WHERE pool_key = 'gemini' AND cycle_number = 1`,
      ).first();
      assert.equal(cycle1Row.weights_snapshot_json, '{"gemini-4-carbon":3}');

      // Later, new device report changes Carbon multiplier to 1 (without triggering another cycle reset)
      await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: memAuth,
        nowMs: day2 + HOUR_MS,
        body: makeIngestBody({
          quota_snapshot: {
            observed_at_ms: day2 + HOUR_MS,
            is_stale: false,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 90,
                remaining_weekly_pct: 85,
                reset_weekly_ms: T0_MS + 7 * DAY_MS,
                rate_estimate: {
                  model_multipliers: [
                    { series_key: 'gemini-4-carbon', model_label: 'Gemini 4 Carbon', multiplier: 1, samples: 30 },
                  ],
                },
              },
            ],
          },
        }),
      });

      // Viewing archived Cycle #1 MUST STILL use frozen Carbon=3 ($300, 12.5%), NOT live Carbon=1 ($100)!
      const hist = await callApi(env, `/api/v1/dashboard/summary?cycle_id=${cycle1Row.cycle_id}`, {
        headers: viewerAuth,
        nowMs: day2 + 2 * HOUR_MS,
      });
      assert.equal(hist.res.status, 200);
      assert.equal(hist.json.kpis.cost_usd, 100);
      assert.equal(hist.json.kpis.quota_cost_usd, 300);
      assert.equal(hist.json.models[0].quota_multiplier, 3);
      assert.equal(hist.json.quota_allocation.pools[0].total_quota_usd, 300);
      assert.equal(hist.json.quota_allocation.pools[0].attributed_used_pct, 12.5);
      assert.equal(hist.json.quota_allocation.pools[0].official_used_pct, null);
      assert.equal(hist.json.quota_allocation.pools[0].unattributed_used_pct, null);

      // Undo Cycle #2 -> restores Cycle #1 with cycle_end_ms = NULL AND weights_snapshot_json = NULL!
      const undoRes = await callApi(env, '/api/v1/cycles/undo', {
        method: 'POST',
        headers: adminAuth,
        nowMs: day2 + 3 * HOUR_MS,
        body: { pool_key: 'gemini', pool_mode: 'shared' },
      });
      assert.equal(undoRes.res.status, 200);

      const restoredCycle1 = await env.DB.prepare(
        `SELECT cycle_end_ms, weights_snapshot_json FROM quota_cycles WHERE cycle_id = ?`,
      )
        .bind(cycle1Row.cycle_id)
        .first();
      assert.equal(restoredCycle1.cycle_end_ms, null);
      assert.equal(restoredCycle1.weights_snapshot_json, null);

      // Now trigger an AUTOMATIC scheduled reset and confirm weights_snapshot_json is frozen automatically too
      const afterWeekly = day2 + 7 * DAY_MS + 60_000;
      await callApi(env, '/api/v1/admin/model-weights', {
        method: 'PUT',
        headers: adminAuth,
        nowMs: afterWeekly - 10_000,
        body: { items: [{ pool_key: 'gemini', series_key: 'gemini-4-carbon', override_multiplier: 2.5 }] },
      });
      const autoResetIngest = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: memAuth,
        nowMs: afterWeekly,
        body: makeIngestBody({
          quota_snapshot: {
            observed_at_ms: afterWeekly,
            is_stale: false,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 100,
                remaining_weekly_pct: 100,
                reset_weekly_ms: afterWeekly + 7 * DAY_MS,
              },
            ],
          },
        }),
      });
      assert.equal(autoResetIngest.res.status, 200);
      assert.equal(autoResetIngest.json.cycles_opened.length, 1);
      assert.equal(autoResetIngest.json.cycles_opened[0].open_reason, 'scheduled_reset');

      const autoClosedRow = await env.DB.prepare(
        `SELECT weights_snapshot_json FROM quota_cycles WHERE cycle_id = ?`,
      )
        .bind(cycle1Row.cycle_id)
        .first();
      assert.equal(autoClosedRow.weights_snapshot_json, '{"gemini-4-carbon":2.5}');
    } finally {
      env.DB.close();
    }
  });
});

describe('Partial Ranges (today/7d/30d) & 5h Window Hardening', () => {
  it('returns null official/unattributed pct with is_partial_range=true for today/7d/30d and guards expired reset_5h_ms', async () => {
    const env = createTestEnv();
    try {
      await seedMember(env, { memberId: 'alice', displayName: 'Alice', token: 'tok_a', quotaShares: 10 });
      const h10 = T0_MS + 10 * HOUR_MS;
      const nowMs = h10 + 30 * 60_000;

      await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: { Authorization: 'Bearer tok_a' },
        nowMs,
        body: makeIngestBody({
          hourly: [
            {
              bucket_hour: '2026-12-10 10:00',
              bucket_start_ms: h10,
              report_date: '2026-12-10',
              totals: {
                calls: 5, sessions: 1, input_tokens: 1000, cache_read_tokens: 0,
                output_tokens: 500, thinking_tokens: 0, total_tokens: 1500,
                cost_usd: 24, saved_cost_usd: 0, unpriced_calls: 0,
              },
              models: [
                {
                  model_id: 'gemini-4-neon-high', model_short: 'neon', pool_key: 'gemini',
                  calls: 5, input_tokens: 1000, cache_read_tokens: 0,
                  output_tokens: 500, thinking_tokens: 0, total_tokens: 1500,
                  cost_usd: 24, saved_cost_usd: 0, unpriced_calls: 0,
                },
              ],
            },
          ],
          quota_snapshot: {
            observed_at_ms: nowMs - 10_000,
            is_stale: false,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 60, // 40% used
                reset_5h_ms: nowMs + 2 * HOUR_MS,
                remaining_weekly_pct: 50, // 50% used
                reset_weekly_ms: T0_MS + 7 * DAY_MS,
              },
            ],
          },
        }),
      });

      const viewerAuth = { Authorization: `Bearer ${env.FAMILY_VIEWER_TOKEN}` };
      for (const range of ['today', '7d', '30d']) {
        const res = await callApi(env, `/api/v1/dashboard/summary?range=${range}&pool=gemini`, {
          headers: viewerAuth,
          nowMs,
        });
        assert.equal(res.res.status, 200);
        const pool = res.json.quota_allocation.pools[0];
        assert.equal(pool.is_partial_range, true, `range=${range} must set is_partial_range=true`);
        assert.equal(pool.official_remaining_pct, null, `range=${range} official_remaining_pct must be null`);
        assert.equal(pool.official_used_pct, null, `range=${range} official_used_pct must be null`);
        assert.equal(pool.unattributed_used_pct, null, `range=${range} unattributed_used_pct must be null`);
        assert.equal(pool.attributed_used_pct, 1); // 24 / 2400 = 1%
      }

      // Active 5h window while reset_5h_ms is in valid future -> official_used_pct = 40
      const fiveHValid = await callApi(env, '/api/v1/dashboard/summary?range=5h&pool=gemini', {
        headers: viewerAuth,
        nowMs,
      });
      assert.equal(fiveHValid.res.status, 200);
      assert.equal(fiveHValid.json.quota_allocation.pools[0].is_partial_range, false);
      assert.equal(fiveHValid.json.quota_allocation.pools[0].official_used_pct, 40);

      // Once nowMs passes reset_5h_ms (expired 5h snapshot), official_used_pct & unattributed_used_pct MUST become null
      const after5hReset = nowMs + 3 * HOUR_MS;
      const fiveHExpired = await callApi(env, '/api/v1/dashboard/summary?range=5h&pool=gemini', {
        headers: viewerAuth,
        nowMs: after5hReset,
      });
      assert.equal(fiveHExpired.res.status, 200);
      assert.equal(fiveHExpired.json.quota_allocation.pools[0].official_remaining_pct, null);
      assert.equal(fiveHExpired.json.quota_allocation.pools[0].official_used_pct, null);
      assert.equal(fiveHExpired.json.quota_allocation.pools[0].unattributed_used_pct, null);
    } finally {
      env.DB.close();
    }
  });
});

describe('Admin Model Weights API (/api/v1/admin/model-weights & overview)', () => {
  it('enforces 401/403/405/400 guards, merges 30d discovered models, and toggles manual override <-> auto', async () => {
    const env = createTestEnv();
    try {
      await seedMember(env, { memberId: 'owner', displayName: 'Owner', token: 'tok_owner' });
      const adminAuth = { Authorization: `Bearer ${env.FAMILY_ADMIN_TOKEN}` };
      const viewerAuth = { Authorization: `Bearer ${env.FAMILY_VIEWER_TOKEN}` };
      const nowMs = T0_MS + 10 * HOUR_MS;

      // 401 unauthenticated
      const unauth = await callApi(env, '/api/v1/admin/model-weights', {
        method: 'PUT',
        nowMs,
        body: { items: [{ pool_key: 'gemini', series_key: 'gemini-4-carbon', override_multiplier: 3 }] },
      });
      assert.equal(unauth.res.status, 401);

      // 403 viewer
      const viewerRes = await callApi(env, '/api/v1/admin/model-weights', {
        method: 'PUT',
        headers: viewerAuth,
        nowMs,
        body: { items: [{ pool_key: 'gemini', series_key: 'gemini-4-carbon', override_multiplier: 3 }] },
      });
      assert.equal(viewerRes.res.status, 403);

      // 405 wrong method
      const wrongMethod = await callApi(env, '/api/v1/admin/model-weights', {
        method: 'POST',
        headers: adminAuth,
        nowMs,
        body: { items: [] },
      });
      assert.equal(wrongMethod.res.status, 405);

      // 400 invalid range / payload
      const badLow = await callApi(env, '/api/v1/admin/model-weights', {
        method: 'PUT',
        headers: adminAuth,
        nowMs,
        body: { items: [{ pool_key: 'gemini', series_key: 'gemini-4-carbon', override_multiplier: 0.05 }] },
      });
      assert.equal(badLow.res.status, 400);

      const badHigh = await callApi(env, '/api/v1/admin/model-weights', {
        method: 'PUT',
        headers: adminAuth,
        nowMs,
        body: { items: [{ pool_key: 'gemini', series_key: 'gemini-4-carbon', override_multiplier: 25 }] },
      });
      assert.equal(badHigh.res.status, 400);

      // Seed usage for an uncalibrated model (claude-opus-5-5-high) + calibrated gemini-4-carbon
      await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: { Authorization: 'Bearer tok_owner' },
        nowMs,
        body: makeIngestBody({
          hourly: [
            {
              bucket_hour: '2026-12-10 10:00',
              bucket_start_ms: nowMs,
              report_date: '2026-12-10',
              totals: {
                calls: 2, sessions: 1, input_tokens: 1000, cache_read_tokens: 0,
                output_tokens: 500, thinking_tokens: 0, total_tokens: 1500,
                cost_usd: 10, saved_cost_usd: 0, unpriced_calls: 0,
              },
              models: [
                {
                  model_id: 'claude-opus-5-5-high', model_short: 'opus-5.5', pool_key: 'claude_gpt',
                  calls: 2, input_tokens: 1000, cache_read_tokens: 0,
                  output_tokens: 500, thinking_tokens: 0, total_tokens: 1500,
                  cost_usd: 10, saved_cost_usd: 0, unpriced_calls: 0,
                },
              ],
            },
          ],
          quota_snapshot: {
            observed_at_ms: nowMs,
            is_stale: false,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 90,
                remaining_weekly_pct: 90,
                rate_estimate: {
                  model_multipliers: [
                    { series_key: 'gemini-4-carbon', model_label: 'Gemini 4 Carbon', multiplier: 3, samples: 12 },
                  ],
                },
              },
            ],
          },
        }),
      });

      // GET /api/v1/admin/overview includes BOTH calibrated gemini-4-carbon AND uncalibrated claude-opus-5-5 (default 1x)
      const ov1 = await callApi(env, '/api/v1/admin/overview', { headers: adminAuth, nowMs });
      assert.equal(ov1.res.status, 200);
      assert.equal(ov1.json.model_weights.length, 2);
      const opusDef = ov1.json.model_weights.find((w) => w.series_key === 'claude-opus-5-5');
      assert.equal(opusDef.pool_key, 'claude_gpt');
      assert.equal(opusDef.effective_multiplier, 1);
      assert.equal(opusDef.source, 'default');
      const carbonAuto = ov1.json.model_weights.find((w) => w.series_key === 'gemini-4-carbon');
      assert.equal(carbonAuto.effective_multiplier, 3);
      assert.equal(carbonAuto.source, 'calibrated');

      // PUT manual override on Carbon -> 4.5
      const put1 = await callApi(env, '/api/v1/admin/model-weights', {
        method: 'PUT',
        headers: adminAuth,
        nowMs: nowMs + 1000,
        body: {
          items: [
            { pool_key: 'gemini', series_key: 'gemini-4-carbon', override_multiplier: 4.5 },
          ],
        },
      });
      assert.equal(put1.res.status, 200);
      const cLocked = put1.json.model_weights.find((w) => w.series_key === 'gemini-4-carbon');
      assert.equal(cLocked.effective_multiplier, 4.5);
      assert.equal(cLocked.override_multiplier, 4.5);
      assert.equal(cLocked.auto_multiplier, 3);
      assert.equal(cLocked.source, 'manual_override');
      assert.equal(cLocked.model_label, 'Gemini 4 Carbon');

      // PUT null override on Carbon -> restores auto 3.0!
      const put2 = await callApi(env, '/api/v1/admin/model-weights', {
        method: 'PUT',
        headers: adminAuth,
        nowMs: nowMs + 2000,
        body: {
          items: [
            { pool_key: 'gemini', series_key: 'gemini-4-carbon', override_multiplier: null },
          ],
        },
      });
      assert.equal(put2.res.status, 200);
      const cRestored = put2.json.model_weights.find((w) => w.series_key === 'gemini-4-carbon');
      assert.equal(cRestored.effective_multiplier, 3);
      assert.equal(cRestored.override_multiplier, null);
      assert.equal(cRestored.auto_multiplier, 3);
      assert.equal(cRestored.source, 'calibrated');
    } finally {
      env.DB.close();
    }
  });
});

describe('Live D1 Migration 003 Compatibility (v1.3.1 -> v1.4)', () => {
  it('migrates an existing v1.3.1 D1 database cleanly via 003_model_quota_weights.sql', async () => {
    const v131SchemaSql = `
      PRAGMA foreign_keys = ON;
      CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO app_settings VALUES ('timezone','Asia/Shanghai',1796832000000),('pool_mode','shared',1796832000000),('tracking_start_ms','1796832000000',1796832000000);
      CREATE TABLE members (
        member_id TEXT PRIMARY KEY, display_name TEXT NOT NULL, avatar_color TEXT NOT NULL DEFAULT '#3b82f6',
        quota_shares REAL NOT NULL DEFAULT 5, ingest_token_hash TEXT NOT NULL UNIQUE,
        active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE devices (
        member_id TEXT NOT NULL, device_id TEXT NOT NULL, device_label TEXT NOT NULL, os TEXT NOT NULL,
        is_ephemeral INTEGER NOT NULL DEFAULT 0, account_mode TEXT NOT NULL DEFAULT 'verified_account',
        collector_version TEXT NOT NULL, usage_monitor_version TEXT, last_seen_at INTEGER NOT NULL,
        last_sync_status TEXT NOT NULL DEFAULT 'ok', last_sync_note TEXT, PRIMARY KEY (member_id, device_id)
      );
      CREATE TABLE device_hourly_usage (
        bucket_hour TEXT NOT NULL, bucket_start_ms INTEGER NOT NULL, report_date TEXT NOT NULL,
        member_id TEXT NOT NULL, device_id TEXT NOT NULL, calls INTEGER NOT NULL DEFAULT 0,
        sessions INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
        thinking_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0, saved_cost_usd REAL NOT NULL DEFAULT 0,
        unpriced_calls INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
        PRIMARY KEY (bucket_start_ms, member_id, device_id)
      );
      CREATE TABLE device_hourly_models (
        bucket_hour TEXT NOT NULL, bucket_start_ms INTEGER NOT NULL, report_date TEXT NOT NULL,
        member_id TEXT NOT NULL, device_id TEXT NOT NULL, model_id TEXT NOT NULL, model_short TEXT NOT NULL,
        pool_key TEXT NOT NULL, calls INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
        thinking_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0, saved_cost_usd REAL NOT NULL DEFAULT 0,
        unpriced_calls INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
        PRIMARY KEY (bucket_start_ms, member_id, device_id, model_id)
      );
      CREATE TABLE member_quota_snapshots (
        member_id TEXT NOT NULL, pool_key TEXT NOT NULL, pool_family TEXT NOT NULL,
        remaining_5h_pct REAL, reset_5h_ms INTEGER, remaining_weekly_pct REAL, reset_weekly_ms INTEGER,
        tier_id TEXT, tier_name TEXT, tier_multiplier REAL, plan_name TEXT,
        is_stale INTEGER NOT NULL DEFAULT 0, observed_at_ms INTEGER NOT NULL,
        reported_by_device TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (member_id, pool_key)
      );
      CREATE TABLE shared_quota_state (
        pool_key TEXT PRIMARY KEY, pool_family TEXT NOT NULL,
        remaining_5h_pct REAL, reset_5h_ms INTEGER, remaining_weekly_pct REAL, reset_weekly_ms INTEGER,
        tier_id TEXT, tier_name TEXT, tier_multiplier REAL, plan_name TEXT,
        is_stale INTEGER NOT NULL DEFAULT 0, observed_at_ms INTEGER NOT NULL,
        reported_by_member TEXT NOT NULL, reported_by_device TEXT NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE quota_cycles (
        cycle_id INTEGER PRIMARY KEY AUTOINCREMENT, scope_type TEXT NOT NULL DEFAULT 'shared',
        member_id TEXT NOT NULL DEFAULT '__shared__', pool_key TEXT NOT NULL, cycle_number INTEGER NOT NULL DEFAULT 1,
        cycle_start_ms INTEGER NOT NULL, expected_reset_ms INTEGER, cycle_end_ms INTEGER,
        open_reason TEXT NOT NULL, prev_remaining_pct REAL, new_remaining_pct REAL,
        triggered_by_member TEXT, note TEXT, created_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX idx_cycles_one_active ON quota_cycles (scope_type, member_id, pool_key) WHERE cycle_end_ms IS NULL;
      INSERT INTO quota_cycles (scope_type, member_id, pool_key, cycle_number, cycle_start_ms, open_reason, note, created_at) VALUES
        ('shared','__shared__','gemini',1,1796832000000,'activation','20x 家庭组激活起算',1796832000000),
        ('shared','__shared__','claude_gpt',1,1796832000000,'activation','20x 家庭组激活起算',1796832000000);
      CREATE TABLE pool_capacity_state (
        pool_key TEXT PRIMARY KEY, default_eq_full_5h_usd REAL NOT NULL, default_eq_full_weekly_usd REAL NOT NULL,
        auto_eq_full_5h_usd REAL, auto_eq_full_weekly_usd REAL, auto_source_5h TEXT, auto_source_weekly TEXT,
        auto_samples_5h INTEGER NOT NULL DEFAULT 0, auto_samples_weekly INTEGER NOT NULL DEFAULT 0,
        auto_observed_at_ms INTEGER NOT NULL DEFAULT 0, auto_reported_by TEXT,
        override_eq_full_5h_usd REAL, override_eq_full_weekly_usd REAL, updated_at INTEGER NOT NULL
      );
      INSERT INTO pool_capacity_state (pool_key, default_eq_full_5h_usd, default_eq_full_weekly_usd, updated_at) VALUES
        ('gemini',600,2400,1796832000000),('claude_gpt',24.6,49.1,1796832000000);
    `;

    const db = new D1DatabaseShim(v131SchemaSql);
    const env = createTestEnv({ DB: db });
    try {
      await seedMember(env, { memberId: 'mig1', displayName: 'MigUser', token: 'tok_mig' });

      // Apply migration 003
      const mig003Sql = fs.readFileSync(MIGRATION_003_PATH, 'utf8');
      await db.exec(mig003Sql);

      const nowMs = T0_MS + 4 * HOUR_MS;
      const ingest = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: { Authorization: 'Bearer tok_mig' },
        nowMs,
        body: makeIngestBody({
          quota_snapshot: {
            observed_at_ms: nowMs,
            is_stale: false,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 90,
                remaining_weekly_pct: 90,
                rate_estimate: {
                  model_multipliers: [
                    { series_key: 'gemini-4-carbon', model_label: 'Gemini 4 Carbon', multiplier: 3, samples: 10 },
                  ],
                },
              },
            ],
          },
        }),
      });
      assert.equal(ingest.res.status, 200);

      const reset = await callApi(env, '/api/v1/cycles/reset', {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.FAMILY_ADMIN_TOKEN}` },
        nowMs: nowMs + 1000,
        body: { scope: 'pool', pool_key: 'gemini', reset_at_ms: nowMs + 1000 },
      });
      assert.equal(reset.res.status, 200);

      const closed = await db
        .prepare(`SELECT weights_snapshot_json FROM quota_cycles WHERE pool_key = 'gemini' AND cycle_number = 1`)
        .first();
      assert.equal(closed.weights_snapshot_json, '{"gemini-4-carbon":3}');
    } finally {
      env.DB.close();
    }
  });
});
