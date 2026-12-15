import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { sha256Hex } from '../src/auth.js';
import {
  BONUS_RESET_CONFIRM_MS,
  analyzeBonusResetSeries,
  evaluateAutoCycleTransition,
  isBonusResetJump,
} from '../src/cycles.js';
import { handleRequest } from '../src/index.js';
import { createTestEnv } from './d1-shim.mjs';

const BASE_URL = 'https://quota.example.com';
const SEC_MS = 1000;
const MIN_MS = 60 * SEC_MS;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;
// 2026-12-10T00:00:00+08:00 (activation cutoff)
const T0_MS = 1796832000000;

async function seedMember(env, { memberId, displayName, token, quotaShares = 5 }) {
  const hash = await sha256Hex(token);
  await env.DB.prepare(
    `INSERT INTO members (member_id, display_name, avatar_color, quota_shares, ingest_token_hash, active, created_at, updated_at)
     VALUES (?, ?, '#3b82f6', ?, ?, 1, ?, ?)`,
  )
    .bind(memberId, displayName, quotaShares, hash, T0_MS, T0_MS)
    .run();
}

function makeQuotaIngestBody({
  deviceId = 'win-pc-spike-01',
  deviceLabel = 'SpikeTest-PC',
  observedAtMs,
  isStale = false,
  pools,
}) {
  return {
    schema_version: 1,
    sent_at_ms: observedAtMs,
    device: {
      device_id: deviceId,
      device_label: deviceLabel,
      os: 'win32',
      is_ephemeral: false,
      account_mode: 'verified_account',
      collector_version: '1.4.1',
      usage_monitor_version: '1.6.2',
      sync_status: 'ok',
      sync_note: null,
    },
    hourly: [],
    quota_snapshot: {
      observed_at_ms: observedAtMs,
      is_stale: isStale,
      tier: {
        tier_id: 'ultra_20x',
        tier_name: 'Ultra 20x',
        tier_multiplier: 20,
        plan_name: 'Google AI Ultra',
      },
      pools,
    },
  };
}

async function callApi(
  env,
  path,
  { method = 'GET', headers = {}, body = undefined, nowMs = T0_MS + 10 * HOUR_MS } = {},
) {
  const init = {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  };
  const req = new Request(`${BASE_URL}${path}`, init);
  const res = await handleRequest(req, env, null, { nowMs });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // non-json
  }
  return { res, text, json };
}

async function getPoolCycles(env, poolKey, { scopeType = 'shared', memberId = '__shared__' } = {}) {
  const res = await env.DB.prepare(
    `SELECT * FROM quota_cycles
     WHERE scope_type = ? AND member_id = ? AND pool_key = ?
     ORDER BY cycle_number ASC`,
  )
    .bind(scopeType, memberId, poolKey)
    .all();
  return res.results || [];
}

describe('Bonus Reset Spike Guard: Pure Helpers & Boundary Conditions', () => {
  it('preserves isBonusResetJump exact thresholds and guards invalid inputs', () => {
    // Rollover drop edges: prevUsed >= 5 && newUsed < 1
    assert.equal(isBonusResetJump(95, 99.1), true);
    assert.equal(isBonusResetJump(95, 99.5), true);
    assert.equal(isBonusResetJump(95, 99.0), false); // newUsed === 1 (not < 1)
    assert.equal(isBonusResetJump(95.1, 100), false); // prevUsed === 4.9 < 5

    // Sudden reset drop edges: prevUsed >= 15 && newUsed <= prevUsed*0.25 && diff >= 15
    assert.equal(isBonusResetJump(80, 95), true); // prevUsed=20, newUsed=5<=5, diff=15
    assert.equal(isBonusResetJump(80, 94.9), false); // diff=14.9 < 15
    assert.equal(isBonusResetJump(85, 96.25), false); // diff=11.25 < 15
    assert.equal(isBonusResetJump(61.8, 100), true);
    assert.equal(isBonusResetJump(100, 100), false);

    // Invalid inputs
    assert.equal(isBonusResetJump(null, 100), false);
    assert.equal(isBonusResetJump(61.8, null), false);
    assert.equal(isBonusResetJump(NaN, 100), false);
    assert.equal(isBonusResetJump(61.8, Infinity), false);
  });

  it('enforces exact BONUS_RESET_CONFIRM_MS boundary and snapback ceiling in analyzeBonusResetSeries', () => {
    const base = T0_MS + 4 * HOUR_MS;

    // 1ms short of confirmation window -> pending (not confirmed)
    const almost = analyzeBonusResetSeries(
      [
        [base, 61.8],
        [base + 10 * SEC_MS, 100],
        [base + 10 * SEC_MS + BONUS_RESET_CONFIRM_MS - 1, 100],
      ],
      { minJumpTsMs: base, maxJumpTsMs: base + HOUR_MS },
    );
    assert.equal(almost.status, 'pending');
    assert.equal(almost.jumpTsMs, base + 10 * SEC_MS);

    // Exact BONUS_RESET_CONFIRM_MS -> confirmed
    const exact = analyzeBonusResetSeries(
      [
        [base, 61.8],
        [base + 10 * SEC_MS, 100],
        [base + 10 * SEC_MS + BONUS_RESET_CONFIRM_MS, 100],
      ],
      { minJumpTsMs: base, maxJumpTsMs: base + HOUR_MS },
    );
    assert.equal(exact.status, 'confirmed');
    assert.equal(exact.cycleStartMs, base + 10 * SEC_MS);
    assert.equal(exact.prevRemainingPct, 61.8);
    assert.equal(exact.newRemainingPct, 100);

    // Small rollover jump (95 -> 99.5, gain=4.5, snapback ceiling = 96.125):
    // snap-back to 95.5 rejected; sustained 98.5 confirmed
    const smallGlitch = analyzeBonusResetSeries(
      [
        [base, 95],
        [base + 10 * SEC_MS, 99.5],
        [base + 20 * SEC_MS, 95.5],
      ],
      { minJumpTsMs: base, maxJumpTsMs: base + HOUR_MS },
    );
    assert.equal(smallGlitch.status, 'none');

    const smallReal = analyzeBonusResetSeries(
      [
        [base, 95],
        [base + 10 * SEC_MS, 99.5],
        [base + 5 * MIN_MS, 98.5],
      ],
      { minJumpTsMs: base, maxJumpTsMs: base + HOUR_MS },
    );
    assert.equal(smallReal.status, 'confirmed');
    assert.equal(smallReal.cycleStartMs, base + 10 * SEC_MS);
  });
});

describe('Bonus Reset Spike Guard: Incident & Multi-Frame Glitch Rejection', () => {
  it('rejects the exact 61.8% -> 100% (10s) -> 61.8% incident and downsampled recovery variants', async () => {
    const env = createTestEnv();
    try {
      await seedMember(env, { memberId: 'hajimi', displayName: '哈基米', token: 'tok_h' });
      const auth = { Authorization: 'Bearer tok_h' };
      const weeklyReset = T0_MS + 7 * DAY_MS;

      // 07:45:00 baseline at 61.8%
      const tBase = T0_MS + 7 * HOUR_MS + 45 * MIN_MS;
      let res = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: tBase,
        body: makeQuotaIngestBody({
          observedAtMs: tBase,
          pools: [
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 52,
              reset_5h_ms: tBase + 3 * HOUR_MS,
              remaining_weekly_pct: 61.8,
              reset_weekly_ms: weeklyReset,
              recent_points: [[tBase, 52, 61.8]],
            },
          ],
        }),
      });
      assert.equal(res.res.status, 200);
      assert.equal(res.json.cycles_opened.length, 0);

      // Exact incident: 07:51:27 (61.8%) -> 07:51:37 (100%) -> 07:51:47 (61.8%), synced at 07:55:00
      const t27 = T0_MS + 7 * HOUR_MS + 51 * MIN_MS + 27 * SEC_MS;
      const t37 = t27 + 10 * SEC_MS;
      const t47 = t27 + 20 * SEC_MS;
      const tSync = T0_MS + 7 * HOUR_MS + 55 * MIN_MS;
      res = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: tSync,
        body: makeQuotaIngestBody({
          observedAtMs: tSync,
          pools: [
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 52,
              reset_5h_ms: tBase + 3 * HOUR_MS,
              remaining_weekly_pct: 61.8,
              reset_weekly_ms: weeklyReset,
              recent_points: [
                [tBase, 52, 61.8],
                [t27, 52, 61.8],
                [t37, 100, 100],
                [t47, 52, 61.8],
                [tSync, 52, 61.8],
              ],
            },
          ],
        }),
      });
      assert.equal(res.res.status, 200);
      assert.equal(res.json.cycles_opened.length, 0);

      // Downsampled variant (older collector dropped 07:51:47; next kept point is 30m later at 61.5%)
      const tDownsampled = T0_MS + 8 * HOUR_MS + 25 * MIN_MS;
      res = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: tDownsampled,
        body: makeQuotaIngestBody({
          observedAtMs: tDownsampled,
          pools: [
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 48,
              reset_5h_ms: tBase + 3 * HOUR_MS,
              remaining_weekly_pct: 61.5,
              reset_weekly_ms: weeklyReset,
              recent_points: [
                [t27, 52, 61.8],
                [t37, 100, 100],
                [tDownsampled, 48, 61.5],
              ],
            },
          ],
        }),
      });
      assert.equal(res.res.status, 200);
      assert.equal(res.json.cycles_opened.length, 0);

      const cycles = await getPoolCycles(env, 'claude_gpt');
      assert.equal(cycles.length, 1);
      assert.equal(cycles[0].open_reason, 'activation');
    } finally {
      env.DB.close();
    }
  });

  it('rejects multi-frame glitches up to 120s (recovering to 61.8%, 61.5%, or 62.0%) and oscillating glitches', async () => {
    const env = createTestEnv();
    try {
      await seedMember(env, { memberId: 'hajimi', displayName: '哈基米', token: 'tok_h' });
      const auth = { Authorization: 'Bearer tok_h' };
      const weeklyReset = T0_MS + 7 * DAY_MS;
      const tBase = T0_MS + 5 * HOUR_MS;

      await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: tBase,
        body: makeQuotaIngestBody({
          observedAtMs: tBase,
          pools: [
            {
              pool_key: 'gemini',
              remaining_5h_pct: 70,
              reset_5h_ms: tBase + 3 * HOUR_MS,
              remaining_weekly_pct: 61.8,
              reset_weekly_ms: weeklyReset,
              recent_points: [[tBase, 70, 61.8]],
            },
          ],
        }),
      });

      // Multi-frame 120s glitch (5 samples at 100% -> recovers to 62.0%) + second quick bounce -> 61.5%
      const gStart = tBase + 30 * MIN_MS;
      const tSync = gStart + 10 * MIN_MS;
      const res = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: tSync,
        body: makeQuotaIngestBody({
          observedAtMs: tSync,
          pools: [
            {
              pool_key: 'gemini',
              remaining_5h_pct: 68,
              reset_5h_ms: tBase + 3 * HOUR_MS,
              remaining_weekly_pct: 61.5,
              reset_weekly_ms: weeklyReset,
              recent_points: [
                [gStart - 10 * SEC_MS, 70, 61.8],
                [gStart, 100, 100],
                [gStart + 30 * SEC_MS, 100, 100],
                [gStart + 60 * SEC_MS, 100, 100],
                [gStart + 90 * SEC_MS, 100, 100],
                [gStart + 120 * SEC_MS, 99.5, 99.5],
                [gStart + 130 * SEC_MS, 70, 62.0],
                [gStart + 3 * MIN_MS, 100, 100],
                [gStart + 3 * MIN_MS + 15 * SEC_MS, 69, 61.5],
                [tSync, 68, 61.5],
              ],
            },
          ],
        }),
      });
      assert.equal(res.res.status, 200);
      assert.equal(res.json.cycles_opened.length, 0);

      const cycles = await getPoolCycles(env, 'gemini');
      assert.equal(cycles.length, 1);
    } finally {
      env.DB.close();
    }
  });
});

describe('Bonus Reset Spike Guard: Tail-of-Batch Spikes & Deferred Real Resets', () => {
  it('defers a tail-of-batch 100% glitch and never cuts when the next sync recovers to 61.8%', async () => {
    const env = createTestEnv();
    try {
      await seedMember(env, { memberId: 'hajimi', displayName: '哈基米', token: 'tok_h' });
      const auth = { Authorization: 'Bearer tok_h' };
      const weeklyReset = T0_MS + 7 * DAY_MS;

      const tBase = T0_MS + 7 * HOUR_MS + 45 * MIN_MS;
      const t27 = T0_MS + 7 * HOUR_MS + 51 * MIN_MS + 27 * SEC_MS;
      const t37 = t27 + 10 * SEC_MS;
      const t40 = t27 + 13 * SEC_MS; // Mid-glitch sync!
      const t47 = t27 + 20 * SEC_MS;
      const tNext = t40 + 10 * MIN_MS;

      // Baseline
      await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: tBase,
        body: makeQuotaIngestBody({
          observedAtMs: tBase,
          pools: [
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 52,
              reset_5h_ms: tBase + 3 * HOUR_MS,
              remaining_weekly_pct: 61.8,
              reset_weekly_ms: weeklyReset,
              recent_points: [[tBase, 52, 61.8]],
            },
          ],
        }),
      });

      // Sync 1 at 07:51:40 right during the 10s 100% glitch -> MUST NOT cut
      const sync1 = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: t40,
        body: makeQuotaIngestBody({
          observedAtMs: t40,
          pools: [
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 100,
              reset_5h_ms: tBase + 3 * HOUR_MS,
              remaining_weekly_pct: 100,
              reset_weekly_ms: weeklyReset,
              recent_points: [
                [tBase, 52, 61.8],
                [t27, 52, 61.8],
                [t37, 100, 100],
              ],
            },
          ],
        }),
      });
      assert.equal(sync1.res.status, 200);
      assert.equal(sync1.json.cycles_opened.length, 0);

      // Sync 2 at 08:01:40 after recovery to 61.8% (prev in DB was 100%) -> MUST NOT cut
      const sync2 = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: tNext,
        body: makeQuotaIngestBody({
          observedAtMs: tNext,
          pools: [
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 50,
              reset_5h_ms: tBase + 3 * HOUR_MS,
              remaining_weekly_pct: 61.8,
              reset_weekly_ms: weeklyReset,
              recent_points: [
                [t27, 52, 61.8],
                [t37, 100, 100],
                [t47, 52, 61.8],
                [tNext, 50, 61.8],
              ],
            },
          ],
        }),
      });
      assert.equal(sync2.res.status, 200);
      assert.equal(sync2.json.cycles_opened.length, 0);

      const cycles = await getPoolCycles(env, 'claude_gpt');
      assert.equal(cycles.length, 1);

      // Pending state must have been cleaned up after snap-back
      const pendingRow = await env.DB.prepare(
        `SELECT value FROM app_settings WHERE key = 'pending_bonus_reset:shared:__shared__:claude_gpt'`,
      ).first();
      assert.equal(pendingRow, null);
    } finally {
      env.DB.close();
    }
  });

  it('confirms a REAL bonus early reset that first arrived as a tail sample, pins cycle_start to jump ts, and never double-cuts', async () => {
    const env = createTestEnv();
    try {
      await seedMember(env, { memberId: 'hajimi', displayName: '哈基米', token: 'tok_h' });
      const auth = { Authorization: 'Bearer tok_h' };
      const weeklyReset = T0_MS + 7 * DAY_MS;

      const tBase = T0_MS + 6 * HOUR_MS;
      const tPre = T0_MS + 7 * HOUR_MS + 51 * MIN_MS + 27 * SEC_MS;
      const tJump = tPre + 10 * SEC_MS;
      const tSync1 = tJump + 3 * SEC_MS; // 3s after jump (unconfirmed tail)
      const tSync1b = tJump + 60 * SEC_MS; // 60s after jump (still < 180s)
      const tSync2 = tJump + 10 * MIN_MS; // 10m after jump (confirmed, decayed to 97%)
      const tSync3 = tJump + 20 * MIN_MS; // 20m after jump (must NOT cut again)

      // Baseline 61.8%
      await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: tBase,
        body: makeQuotaIngestBody({
          observedAtMs: tBase,
          pools: [
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 55,
              reset_5h_ms: tBase + 3 * HOUR_MS,
              remaining_weekly_pct: 61.8,
              reset_weekly_ms: weeklyReset,
              recent_points: [[tBase, 55, 61.8]],
            },
          ],
        }),
      });

      // Sync 1 (tail 100%) -> deferred
      const sync1 = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: tSync1,
        body: makeQuotaIngestBody({
          observedAtMs: tSync1,
          pools: [
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 100,
              reset_5h_ms: tSync1 + 5 * HOUR_MS,
              remaining_weekly_pct: 100,
              reset_weekly_ms: weeklyReset,
              recent_points: [
                [tPre, 55, 61.8],
                [tJump, 100, 100],
              ],
            },
          ],
        }),
      });
      assert.equal(sync1.json.cycles_opened.length, 0);

      // Sync 1b (60s later, still 100%) -> still deferred
      const sync1b = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: tSync1b,
        body: makeQuotaIngestBody({
          observedAtMs: tSync1b,
          pools: [
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 100,
              reset_5h_ms: tSync1 + 5 * HOUR_MS,
              remaining_weekly_pct: 99.5,
              reset_weekly_ms: weeklyReset,
              recent_points: [
                [tPre, 55, 61.8],
                [tJump, 100, 100],
                [tSync1b, 100, 99.5],
              ],
            },
          ],
        }),
      });
      assert.equal(sync1b.json.cycles_opened.length, 0);

      // Sync 2 (10m later, gradual decay to 97%) -> MUST cut once with cycle_start_ms === tJump!
      const sync2 = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: tSync2,
        body: makeQuotaIngestBody({
          observedAtMs: tSync2,
          pools: [
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 94,
              reset_5h_ms: tSync1 + 5 * HOUR_MS,
              remaining_weekly_pct: 97,
              reset_weekly_ms: weeklyReset,
              recent_points: [
                [tPre, 55, 61.8],
                [tJump, 100, 100],
                [tSync1b, 100, 99.5],
                [tSync2, 94, 97],
              ],
            },
          ],
        }),
      });
      assert.equal(sync2.res.status, 200);
      assert.equal(sync2.json.cycles_opened.length, 1);
      assert.equal(sync2.json.cycles_opened[0].open_reason, 'bonus_early_reset');
      assert.equal(sync2.json.cycles_opened[0].cycle_start_ms, tJump);

      // Sync 3 (20m later, replaying same recent_points) -> MUST NOT cut again
      const sync3 = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: tSync3,
        body: makeQuotaIngestBody({
          observedAtMs: tSync3,
          pools: [
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 90,
              reset_5h_ms: tSync1 + 5 * HOUR_MS,
              remaining_weekly_pct: 95,
              reset_weekly_ms: weeklyReset,
              recent_points: [
                [tPre, 55, 61.8],
                [tJump, 100, 100],
                [tSync2, 94, 97],
                [tSync3, 90, 95],
              ],
            },
          ],
        }),
      });
      assert.equal(sync3.json.cycles_opened.length, 0);

      const cycles = await getPoolCycles(env, 'claude_gpt');
      assert.equal(cycles.length, 2);
      assert.equal(cycles[1].cycle_start_ms, tJump);
      assert.equal(cycles[1].prev_remaining_pct, 61.8);
      assert.equal(cycles[1].new_remaining_pct, 100);
    } finally {
      env.DB.close();
    }
  });

  it('survives cross-device deferral when Device B lacks pre-jump history (or sends empty recent_points)', async () => {
    const env = createTestEnv();
    try {
      await seedMember(env, { memberId: 'alice', displayName: 'Alice', token: 'tok_a' });
      await seedMember(env, { memberId: 'bob', displayName: 'Bob', token: 'tok_b' });
      const authA = { Authorization: 'Bearer tok_a' };
      const authB = { Authorization: 'Bearer tok_b' };
      const weeklyReset = T0_MS + 7 * DAY_MS;

      const tBase = T0_MS + 4 * HOUR_MS;
      const tPre = T0_MS + 5 * HOUR_MS;
      const tJump = tPre + 10 * SEC_MS;
      const tSync1 = tJump + 5 * SEC_MS;
      const tSync2 = tJump + 8 * MIN_MS;

      await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: authA,
        nowMs: tBase,
        body: makeQuotaIngestBody({
          deviceId: 'dev-alice',
          observedAtMs: tBase,
          pools: [
            {
              pool_key: 'gemini',
              remaining_5h_pct: 60,
              reset_5h_ms: tBase + 3 * HOUR_MS,
              remaining_weekly_pct: 61.8,
              reset_weekly_ms: weeklyReset,
              recent_points: [[tBase, 60, 61.8]],
            },
          ],
        }),
      });

      // Device A sees unconfirmed tail 100%
      const s1 = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: authA,
        nowMs: tSync1,
        body: makeQuotaIngestBody({
          deviceId: 'dev-alice',
          observedAtMs: tSync1,
          pools: [
            {
              pool_key: 'gemini',
              remaining_5h_pct: 100,
              reset_5h_ms: tSync1 + 5 * HOUR_MS,
              remaining_weekly_pct: 100,
              reset_weekly_ms: weeklyReset,
              recent_points: [
                [tPre, 60, 61.8],
                [tJump, 100, 100],
              ],
            },
          ],
        }),
      });
      assert.equal(s1.json.cycles_opened.length, 0);

      // Device B freshly boots 8m later and only reports 100% with no pre-jump history
      const s2 = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: authB,
        nowMs: tSync2,
        body: makeQuotaIngestBody({
          deviceId: 'dev-bob',
          observedAtMs: tSync2,
          pools: [
            {
              pool_key: 'gemini',
              remaining_5h_pct: 99,
              reset_5h_ms: tSync1 + 5 * HOUR_MS,
              remaining_weekly_pct: 99,
              reset_weekly_ms: weeklyReset,
              recent_points: [[tSync2, 99, 99]],
            },
          ],
        }),
      });
      assert.equal(s2.res.status, 200);
      assert.equal(s2.json.cycles_opened.length, 1);
      assert.equal(s2.json.cycles_opened[0].open_reason, 'bonus_early_reset');
      assert.equal(s2.json.cycles_opened[0].cycle_start_ms, tJump);
    } finally {
      env.DB.close();
    }
  });
});

describe('Bonus Reset Spike Guard: Real Resets, Heavy Burn Masking & Glitch-Before-Real', () => {
  it('detects real bonus reset followed by rapid heavy burn (61.8 -> 100 -> 80) AND burn below pre-level hours later', async () => {
    const env = createTestEnv();
    try {
      await seedMember(env, { memberId: 'hajimi', displayName: '哈基米', token: 'tok_h' });
      const auth = { Authorization: 'Bearer tok_h' };
      const weeklyReset = T0_MS + 7 * DAY_MS;

      const tBase = T0_MS + 3 * HOUR_MS;
      await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: tBase,
        body: makeQuotaIngestBody({
          observedAtMs: tBase,
          pools: [
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 50,
              reset_5h_ms: tBase + 3 * HOUR_MS,
              remaining_weekly_pct: 61.8,
              reset_weekly_ms: weeklyReset,
              recent_points: [[tBase, 50, 61.8]],
            },
            {
              pool_key: 'gemini',
              remaining_5h_pct: 50,
              reset_5h_ms: tBase + 3 * HOUR_MS,
              remaining_weekly_pct: 61.8,
              reset_weekly_ms: weeklyReset,
              recent_points: [[tBase, 50, 61.8]],
            },
          ],
        }),
      });

      const tJump = T0_MS + 5 * HOUR_MS;
      const tSync = tJump + 2 * HOUR_MS;

      // claude_gpt: 61.8 -> 100 (at tJump) -> 80 (at tJump+10m, incoming=80)
      // gemini: 61.8 -> 100 (at tJump) -> 92 (at tJump+10m, confirmed!) -> 45 (at tJump+2h, below pre-level!)
      const res = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: tSync,
        body: makeQuotaIngestBody({
          observedAtMs: tSync,
          pools: [
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 60,
              reset_5h_ms: tSync + 3 * HOUR_MS,
              remaining_weekly_pct: 80,
              reset_weekly_ms: weeklyReset,
              recent_points: [
                [tJump - 10 * SEC_MS, 50, 61.8],
                [tJump, 100, 100],
                [tJump + 10 * MIN_MS, 60, 80],
              ],
            },
            {
              pool_key: 'gemini',
              remaining_5h_pct: 30,
              reset_5h_ms: tSync + 3 * HOUR_MS,
              remaining_weekly_pct: 45,
              reset_weekly_ms: weeklyReset,
              recent_points: [
                [tJump - 10 * SEC_MS, 50, 61.8],
                [tJump, 100, 100],
                [tJump + 10 * MIN_MS, 85, 92],
                [tSync, 30, 45],
              ],
            },
          ],
        }),
      });

      assert.equal(res.res.status, 200);
      assert.equal(res.json.cycles_opened.length, 2);
      const claudeCycle = res.json.cycles_opened.find((c) => c.pool_key === 'claude_gpt');
      const geminiCycle = res.json.cycles_opened.find((c) => c.pool_key === 'gemini');
      assert.equal(claudeCycle.open_reason, 'bonus_early_reset');
      assert.equal(claudeCycle.cycle_start_ms, tJump);
      assert.equal(geminiCycle.open_reason, 'bonus_early_reset');
      assert.equal(geminiCycle.cycle_start_ms, tJump);
    } finally {
      env.DB.close();
    }
  });

  it('ignores an earlier glitch and pins cycle_start to the SECOND (confirmed) real reset in the same batch', async () => {
    const env = createTestEnv();
    try {
      await seedMember(env, { memberId: 'hajimi', displayName: '哈基米', token: 'tok_h' });
      const auth = { Authorization: 'Bearer tok_h' };
      const weeklyReset = T0_MS + 7 * DAY_MS;

      const tBase = T0_MS + 4 * HOUR_MS;
      await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: tBase,
        body: makeQuotaIngestBody({
          observedAtMs: tBase,
          pools: [
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 50,
              reset_5h_ms: tBase + 3 * HOUR_MS,
              remaining_weekly_pct: 61.8,
              reset_weekly_ms: weeklyReset,
              recent_points: [[tBase, 50, 61.8]],
            },
          ],
        }),
      });

      const tGlitch = T0_MS + 5 * HOUR_MS;
      const tRealPre = T0_MS + 6 * HOUR_MS;
      const tRealJump = tRealPre + 10 * SEC_MS;
      const tSync = tRealJump + 10 * MIN_MS;

      const res = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: tSync,
        body: makeQuotaIngestBody({
          observedAtMs: tSync,
          pools: [
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 100,
              reset_5h_ms: tSync + 5 * HOUR_MS,
              remaining_weekly_pct: 100,
              reset_weekly_ms: weeklyReset,
              recent_points: [
                [tGlitch - 10 * SEC_MS, 50, 61.8],
                [tGlitch, 100, 100],
                [tGlitch + 10 * SEC_MS, 50, 61.8],
                [tRealPre, 45, 58.0],
                [tRealJump, 100, 100],
                [tSync, 100, 100],
              ],
            },
          ],
        }),
      });
      assert.equal(res.res.status, 200);
      assert.equal(res.json.cycles_opened.length, 1);
      assert.equal(res.json.cycles_opened[0].open_reason, 'bonus_early_reset');
      assert.equal(res.json.cycles_opened[0].cycle_start_ms, tRealJump);

      const cycles = await getPoolCycles(env, 'claude_gpt');
      assert.equal(cycles[1].cycle_start_ms, tRealJump);
      assert.equal(cycles[1].prev_remaining_pct, 58.0);
      assert.equal(cycles[1].new_remaining_pct, 100);
    } finally {
      env.DB.close();
    }
  });
});

describe('Bonus Reset Spike Guard: Multi-Device, Pools, 5h-Only, per_member, Undo & Hygiene', () => {
  it('handles out-of-order multi-device syncs, deduplicates same real reset across two devices, and isolates pools & 5h spikes', async () => {
    const env = createTestEnv();
    try {
      await seedMember(env, { memberId: 'alice', displayName: 'Alice', token: 'tok_a' });
      await seedMember(env, { memberId: 'bob', displayName: 'Bob', token: 'tok_b' });
      const authA = { Authorization: 'Bearer tok_a' };
      const authB = { Authorization: 'Bearer tok_b' };
      const weeklyReset = T0_MS + 7 * DAY_MS;

      const tBase = T0_MS + 4 * HOUR_MS;
      await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: authA,
        nowMs: tBase,
        body: makeQuotaIngestBody({
          deviceId: 'dev-a',
          observedAtMs: tBase,
          pools: [
            {
              pool_key: 'gemini',
              remaining_5h_pct: 40,
              reset_5h_ms: tBase + 2 * HOUR_MS,
              remaining_weekly_pct: 61.8,
              reset_weekly_ms: weeklyReset,
              recent_points: [[tBase, 40, 61.8]],
            },
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 40,
              reset_5h_ms: tBase + 2 * HOUR_MS,
              remaining_weekly_pct: 61.8,
              reset_weekly_ms: weeklyReset,
              recent_points: [[tBase, 40, 61.8]],
            },
          ],
        }),
      });

      // 5h-only spike on claude_gpt (weekly steady at 61.8%) + tail spike on gemini
      const tGlitch = T0_MS + 5 * HOUR_MS;
      const sTail = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: authA,
        nowMs: tGlitch + 5 * SEC_MS,
        body: makeQuotaIngestBody({
          deviceId: 'dev-a',
          observedAtMs: tGlitch + 5 * SEC_MS,
          pools: [
            {
              pool_key: 'gemini',
              remaining_5h_pct: 100,
              reset_5h_ms: tBase + 2 * HOUR_MS,
              remaining_weekly_pct: 100,
              reset_weekly_ms: weeklyReset,
              recent_points: [
                [tGlitch - 10 * SEC_MS, 40, 61.8],
                [tGlitch, 100, 100],
              ],
            },
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 100,
              reset_5h_ms: tGlitch + 5 * HOUR_MS,
              remaining_weekly_pct: 61.8,
              reset_weekly_ms: weeklyReset,
              recent_points: [
                [tGlitch - 10 * SEC_MS, 40, 61.8],
                [tGlitch, 100, 61.8],
                [tGlitch + 5 * SEC_MS, 100, 61.8],
              ],
            },
          ],
        }),
      });
      assert.equal(sTail.json.cycles_opened.length, 0);

      // Device B sends an OLDER out-of-order snapshot -> shared_quota_state monotonic guard rejects overwrite
      const sOlder = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: authB,
        nowMs: tGlitch + 15 * SEC_MS,
        body: makeQuotaIngestBody({
          deviceId: 'dev-b',
          observedAtMs: tGlitch - 5 * SEC_MS,
          pools: [
            {
              pool_key: 'gemini',
              remaining_5h_pct: 40,
              reset_5h_ms: tBase + 2 * HOUR_MS,
              remaining_weekly_pct: 61.8,
              reset_weekly_ms: weeklyReset,
              recent_points: [[tGlitch - 5 * SEC_MS, 40, 61.8]],
            },
          ],
        }),
      });
      assert.equal(sOlder.json.cycles_opened.length, 0);
      const sharedAfterOlder = await env.DB.prepare(
        'SELECT observed_at_ms, remaining_weekly_pct FROM shared_quota_state WHERE pool_key = ?',
      )
        .bind('gemini')
        .first();
      assert.equal(sharedAfterOlder.observed_at_ms, tGlitch + 5 * SEC_MS);
      assert.equal(sharedAfterOlder.remaining_weekly_pct, 100);

      // Device B sends newer recovered 61.8% on gemini -> clears pending, no cut
      const tRecover = tGlitch + 5 * MIN_MS;
      const sRecover = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: authB,
        nowMs: tRecover,
        body: makeQuotaIngestBody({
          deviceId: 'dev-b',
          observedAtMs: tRecover,
          pools: [
            {
              pool_key: 'gemini',
              remaining_5h_pct: 40,
              reset_5h_ms: tBase + 2 * HOUR_MS,
              remaining_weekly_pct: 61.8,
              reset_weekly_ms: weeklyReset,
              recent_points: [
                [tBase, 40, 61.8],
                [tRecover, 40, 61.8],
              ],
            },
          ],
        }),
      });
      assert.equal(sRecover.json.cycles_opened.length, 0);

      // Real reset on claude_gpt reported by BOTH Device A and Device B (with 1m clock difference)
      const tReal = T0_MS + 7 * HOUR_MS;
      const sRealA = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: authA,
        nowMs: tReal + 10 * MIN_MS,
        body: makeQuotaIngestBody({
          deviceId: 'dev-a',
          observedAtMs: tReal + 10 * MIN_MS,
          pools: [
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 100,
              reset_5h_ms: tReal + 5 * HOUR_MS,
              remaining_weekly_pct: 100,
              reset_weekly_ms: weeklyReset,
              recent_points: [
                [tReal - 10 * SEC_MS, 40, 61.8],
                [tReal, 100, 100],
                [tReal + 10 * MIN_MS, 100, 100],
              ],
            },
          ],
        }),
      });
      assert.equal(sRealA.json.cycles_opened.length, 1);
      assert.equal(sRealA.json.cycles_opened[0].pool_key, 'claude_gpt');

      // Device B reports same reset 40m later (past cooldown relative to observed_at, but jump ts is tReal+1m < tReal+30m)
      const sRealB = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: authB,
        nowMs: tReal + 40 * MIN_MS,
        body: makeQuotaIngestBody({
          deviceId: 'dev-b',
          observedAtMs: tReal + 40 * MIN_MS,
          pools: [
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 95,
              reset_5h_ms: tReal + 5 * HOUR_MS,
              remaining_weekly_pct: 96,
              reset_weekly_ms: weeklyReset,
              recent_points: [
                [tReal + 50 * SEC_MS, 40, 61.8],
                [tReal + 60 * SEC_MS, 100, 100],
                [tReal + 40 * MIN_MS, 95, 96],
              ],
            },
          ],
        }),
      });
      assert.equal(sRealB.json.cycles_opened.length, 0);

      assert.equal((await getPoolCycles(env, 'claude_gpt')).length, 2);
      assert.equal((await getPoolCycles(env, 'gemini')).length, 1);
    } finally {
      env.DB.close();
    }
  });

  it('respects admin undo (no immediate re-cut on recent_points replay) while still detecting a subsequent new bonus reset', async () => {
    const env = createTestEnv();
    try {
      await seedMember(env, { memberId: 'hajimi', displayName: '哈基米', token: 'tok_h' });
      const auth = { Authorization: 'Bearer tok_h' };
      const adminAuth = { Authorization: `Bearer ${env.FAMILY_ADMIN_TOKEN}` };
      const weeklyReset = T0_MS + 7 * DAY_MS;

      const tBase = T0_MS + 3 * HOUR_MS;
      await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: tBase,
        body: makeQuotaIngestBody({
          observedAtMs: tBase,
          pools: [
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 60,
              reset_5h_ms: tBase + 3 * HOUR_MS,
              remaining_weekly_pct: 60,
              reset_weekly_ms: weeklyReset,
              recent_points: [[tBase, 60, 60]],
            },
          ],
        }),
      });

      // Auto-open Cycle #2 at tJump1
      const tJump1 = T0_MS + 5 * HOUR_MS;
      const tObs1 = tJump1 + 5 * MIN_MS;
      const open1 = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: tObs1,
        body: makeQuotaIngestBody({
          observedAtMs: tObs1,
          pools: [
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 100,
              reset_5h_ms: tObs1 + 5 * HOUR_MS,
              remaining_weekly_pct: 100,
              reset_weekly_ms: weeklyReset,
              recent_points: [
                [tJump1 - 10 * SEC_MS, 60, 60],
                [tJump1, 100, 100],
                [tObs1, 100, 100],
              ],
            },
          ],
        }),
      });
      assert.equal(open1.json.cycles_opened.length, 1);

      // Admin undoes Cycle #2
      const tUndo = tObs1 + 5 * MIN_MS;
      const undoRes = await callApi(env, '/api/v1/cycles/undo', {
        method: 'POST',
        headers: adminAuth,
        nowMs: tUndo,
        body: { pool_key: 'claude_gpt', pool_mode: 'shared' },
      });
      assert.equal(undoRes.res.status, 200);
      assert.equal((await getPoolCycles(env, 'claude_gpt')).length, 1);

      // Next sync replays recent_points containing tJump1 (even +5s skewed) -> MUST NOT re-open!
      const tReplay = tUndo + 10 * MIN_MS;
      const replayRes = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: tReplay,
        body: makeQuotaIngestBody({
          observedAtMs: tReplay,
          pools: [
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 95,
              reset_5h_ms: tObs1 + 5 * HOUR_MS,
              remaining_weekly_pct: 95,
              reset_weekly_ms: weeklyReset,
              recent_points: [
                [tJump1 - 5 * SEC_MS, 60, 60],
                [tJump1 + 5 * SEC_MS, 100, 100],
                [tReplay, 95, 95],
              ],
            },
          ],
        }),
      });
      assert.equal(replayRes.json.cycles_opened.length, 0);
      assert.equal((await getPoolCycles(env, 'claude_gpt')).length, 1);

      // Later genuinely NEW bonus reset after tUndo -> MUST still detect!
      const tJump2 = tUndo + 2 * HOUR_MS;
      const tObs2 = tJump2 + 5 * MIN_MS;
      const open2 = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: tObs2,
        body: makeQuotaIngestBody({
          observedAtMs: tObs2,
          pools: [
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 100,
              reset_5h_ms: tObs2 + 5 * HOUR_MS,
              remaining_weekly_pct: 100,
              reset_weekly_ms: weeklyReset,
              recent_points: [
                [tJump2 - 10 * SEC_MS, 40, 50],
                [tJump2, 100, 100],
                [tObs2, 100, 100],
              ],
            },
          ],
        }),
      });
      assert.equal(open2.json.cycles_opened.length, 1);
      assert.equal(open2.json.cycles_opened[0].cycle_start_ms, tJump2);
    } finally {
      env.DB.close();
    }
  });

  it('applies identical spike rejection in per_member mode and preserves scheduled_reset on shifted reset_weekly_ms', async () => {
    const env = createTestEnv();
    try {
      await seedMember(env, { memberId: 'alice', displayName: 'Alice', token: 'tok_a' });
      await env.DB.prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ('pool_mode', 'per_member', ?)
         ON CONFLICT(key) DO UPDATE SET value = 'per_member'`,
      )
        .bind(T0_MS)
        .run();

      const authA = { Authorization: 'Bearer tok_a' };
      const weeklyReset1 = T0_MS + 7 * DAY_MS;
      const tBase = T0_MS + 4 * HOUR_MS;

      await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: authA,
        nowMs: tBase,
        body: makeQuotaIngestBody({
          deviceId: 'dev-a',
          observedAtMs: tBase,
          pools: [
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 55,
              reset_5h_ms: tBase + 3 * HOUR_MS,
              remaining_weekly_pct: 61.8,
              reset_weekly_ms: weeklyReset1,
              recent_points: [[tBase, 55, 61.8]],
            },
          ],
        }),
      });

      // Incident glitch in per_member mode -> neither shared nor member scope opens a cycle
      const tGlitch = T0_MS + 5 * HOUR_MS;
      const sGlitch = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: authA,
        nowMs: tGlitch + 2 * MIN_MS,
        body: makeQuotaIngestBody({
          deviceId: 'dev-a',
          observedAtMs: tGlitch + 2 * MIN_MS,
          pools: [
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 55,
              reset_5h_ms: tBase + 3 * HOUR_MS,
              remaining_weekly_pct: 61.8,
              reset_weekly_ms: weeklyReset1,
              recent_points: [
                [tGlitch - 10 * SEC_MS, 55, 61.8],
                [tGlitch, 100, 100],
                [tGlitch + 10 * SEC_MS, 55, 61.8],
                [tGlitch + 2 * MIN_MS, 55, 61.8],
              ],
            },
          ],
        }),
      });
      assert.equal(sGlitch.json.cycles_opened.length, 0);
      assert.equal(
        (await getPoolCycles(env, 'claude_gpt', { scopeType: 'member', memberId: 'alice' })).length,
        1,
      );

      // Scheduled reset via shifted reset_weekly_ms (> 1h forward) remains unaffected
      const tShift = T0_MS + 6 * HOUR_MS;
      const sShift = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: authA,
        nowMs: tShift,
        body: makeQuotaIngestBody({
          deviceId: 'dev-a',
          observedAtMs: tShift,
          pools: [
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 100,
              reset_5h_ms: tShift + 5 * HOUR_MS,
              remaining_weekly_pct: 100,
              reset_weekly_ms: weeklyReset1 + 7 * DAY_MS,
              recent_points: [[tShift, 100, 100]],
            },
          ],
        }),
      });
      assert.equal(sShift.json.cycles_opened.length, 2); // shared + member
      assert.ok(sShift.json.cycles_opened.every((c) => c.open_reason === 'scheduled_reset'));
    } finally {
      env.DB.close();
    }
  });

  it('handles unsorted, duplicate-ts, non-numeric, cooldown-bound, and future recent_points safely', async () => {
    const env = createTestEnv();
    try {
      const tStart = T0_MS;
      const tObs = T0_MS + 3 * HOUR_MS;
      const prev = {
        observed_at_ms: T0_MS + HOUR_MS,
        remaining_weekly_pct: 61.8,
        reset_weekly_ms: T0_MS + 7 * DAY_MS,
      };

      // Unsorted + duplicate ts + non-numeric + future point + spike inside 30m cooldown -> NO cut
      const opened = await evaluateAutoCycleTransition(env.DB, {
        scopeType: 'shared',
        memberId: '__shared__',
        poolKey: 'gemini',
        prev,
        incoming: {
          observed_at_ms: tObs,
          is_stale: false,
          remaining_weekly_pct: 61.8,
          reset_weekly_ms: T0_MS + 7 * DAY_MS,
          recent_points: [
            [tObs + 10 * MIN_MS, 100, 100], // future > observed_at_ms -> ignored
            [tStart + 10 * MIN_MS, 100, 100], // inside 30m cooldown -> ignored
            [tStart + 5 * MIN_MS, 50, 50],
            [T0_MS + 2 * HOUR_MS, 100, 100], // duplicate ts overwritten by 61.8 below
            [T0_MS + 2 * HOUR_MS, 50, 61.8],
            [T0_MS + 2 * HOUR_MS + 10 * SEC_MS, 50, null], // non-numeric -> ignored
            [tObs, 50, 61.8],
          ],
        },
        triggeredByMember: 'hajimi',
        trackingStartMs: T0_MS,
        nowMs: tObs,
      });
      assert.equal(opened, null);
    } finally {
      env.DB.close();
    }
  });

  it('clears pending tail jump on manual_reset, ignores glitch during manual cooldown, and preserves legacy no-recent_points fallback', async () => {
    const env = createTestEnv();
    try {
      await seedMember(env, { memberId: 'hajimi', displayName: '哈基米', token: 'tok_h' });
      const auth = { Authorization: 'Bearer tok_h' };
      const adminAuth = { Authorization: `Bearer ${env.FAMILY_ADMIN_TOKEN}` };
      const weeklyReset = T0_MS + 7 * DAY_MS;

      const tBase = T0_MS + 3 * HOUR_MS;
      await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: tBase,
        body: makeQuotaIngestBody({
          observedAtMs: tBase,
          pools: [
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 50,
              reset_5h_ms: tBase + 3 * HOUR_MS,
              remaining_weekly_pct: 61.8,
              reset_weekly_ms: weeklyReset,
              recent_points: [[tBase, 50, 61.8]],
            },
            {
              pool_key: 'gemini',
              remaining_5h_pct: 50,
              reset_5h_ms: tBase + 3 * HOUR_MS,
              remaining_weekly_pct: 61.8,
              reset_weekly_ms: weeklyReset,
            },
          ],
        }),
      });

      // Seed a pending tail jump on claude_gpt
      const tTail = T0_MS + 4 * HOUR_MS;
      const tailRes = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: tTail + 5 * SEC_MS,
        body: makeQuotaIngestBody({
          observedAtMs: tTail + 5 * SEC_MS,
          pools: [
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 100,
              reset_5h_ms: tTail + 5 * HOUR_MS,
              remaining_weekly_pct: 100,
              reset_weekly_ms: weeklyReset,
              recent_points: [
                [tTail - 10 * SEC_MS, 50, 61.8],
                [tTail, 100, 100],
              ],
            },
          ],
        }),
      });
      assert.equal(tailRes.json.cycles_opened.length, 0);

      // Manual reset on claude_gpt must clear the pending state
      const tManual = tTail + 2 * MIN_MS;
      const manRes = await callApi(env, '/api/v1/cycles/reset', {
        method: 'POST',
        headers: adminAuth,
        nowMs: tManual,
        body: { scope: 'pool', pool_key: 'claude_gpt', reset_at_ms: tManual, note: 'manual' },
      });
      assert.equal(manRes.res.status, 200);
      const pendingAfterManual = await env.DB.prepare(
        `SELECT value FROM app_settings WHERE key = 'pending_bonus_reset:shared:__shared__:claude_gpt'`,
      ).first();
      assert.equal(pendingAfterManual, null);

      // Glitch inside 30m manual-reset cooldown -> ignored
      const tCooldownGlitch = tManual + 10 * MIN_MS;
      const coolRes = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: tCooldownGlitch,
        body: makeQuotaIngestBody({
          observedAtMs: tCooldownGlitch,
          pools: [
            {
              pool_key: 'claude_gpt',
              remaining_5h_pct: 100,
              reset_5h_ms: tCooldownGlitch + 5 * HOUR_MS,
              remaining_weekly_pct: 100,
              reset_weekly_ms: weeklyReset,
              recent_points: [
                [tManual + 2 * MIN_MS, 60, 61.8],
                [tManual + 3 * MIN_MS, 100, 100],
                [tCooldownGlitch, 100, 100],
              ],
            },
          ],
        }),
      });
      assert.equal(coolRes.json.cycles_opened.length, 0);

      // Legacy collector omitting recent_points entirely on gemini -> direct prev->incoming bonus reset still works
      const tLegacy = T0_MS + 5 * HOUR_MS;
      const legacyRes = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: tLegacy,
        body: makeQuotaIngestBody({
          observedAtMs: tLegacy,
          pools: [
            {
              pool_key: 'gemini',
              remaining_5h_pct: 100,
              reset_5h_ms: tLegacy + 5 * HOUR_MS,
              remaining_weekly_pct: 100,
              reset_weekly_ms: weeklyReset,
            },
          ],
        }),
      });
      assert.equal(legacyRes.res.status, 200);
      assert.equal(legacyRes.json.cycles_opened.length, 1);
      assert.equal(legacyRes.json.cycles_opened[0].pool_key, 'gemini');
      assert.equal(legacyRes.json.cycles_opened[0].open_reason, 'bonus_early_reset');
      assert.equal(legacyRes.json.cycles_opened[0].cycle_start_ms, tLegacy);
    } finally {
      env.DB.close();
    }
  });
});
