import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { bytesToBase64Url, sha256Hex, signLegacyV1SessionValue } from '../src/auth.js';
import { handleRequest } from '../src/index.js';
import { createTestEnv } from './d1-shim.mjs';

const BASE_URL = 'https://quota.example.com';
const HOUR_MS = 3600000;
const DAY_MS = 86400000;
const T0_MS = 1796832000000;

const textEncoder = new TextEncoder();

async function hmacSign(rawSecret, payloadStr) {
  const key = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(rawSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, textEncoder.encode(payloadStr));
  return bytesToBase64Url(new Uint8Array(sig));
}

async function forgeV2Cookie(rawSecret, payloadObj) {
  const payloadB64 = bytesToBase64Url(textEncoder.encode(JSON.stringify(payloadObj)));
  const sig = await hmacSign(rawSecret, payloadB64);
  return `agy_family_session=${payloadB64}.${sig}`;
}

async function seedMember(env, { memberId, displayName, token, quotaShares = 5 }) {
  const hash = await sha256Hex(token);
  await env.DB.prepare(
    `INSERT INTO members (member_id, display_name, avatar_color, quota_shares, ingest_token_hash, active, created_at, updated_at)
     VALUES (?, ?, '#3b82f6', ?, ?, 1, ?, ?)`,
  )
    .bind(memberId, displayName, quotaShares, hash, T0_MS, T0_MS)
    .run();
}

function makeIngestBody(overrides = {}) {
  return {
    schema_version: 1,
    sent_at_ms: T0_MS + 14 * HOUR_MS,
    device: {
      device_id: 'win-pc-sec-01',
      device_label: 'SecTest-PC',
      os: 'win32',
      is_ephemeral: false,
      account_mode: 'verified_account',
      collector_version: '1.3.0',
      usage_monitor_version: '1.6.2',
      sync_status: 'ok',
      sync_note: null,
      ...(overrides.device || {}),
    },
    hourly: overrides.hourly !== undefined ? overrides.hourly : [],
    quota_snapshot: overrides.quota_snapshot !== undefined ? overrides.quota_snapshot : null,
  };
}

async function callApi(
  env,
  path,
  { method = 'GET', headers = {}, body = undefined, nowMs = T0_MS + 15 * HOUR_MS } = {},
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
    // ignore non-json
  }
  return { res, text, json };
}

describe('FIX-01: Role-Split Session Cookie Signing Keys', () => {
  it('blocks viewer-derived HMAC forgery of admin cookies while preserving viewer & legacy v1 cookies', async () => {
    const env = createTestEnv();
    try {
      const nowMs = T0_MS + 12 * HOUR_MS;
      const iat = Math.floor(nowMs / 1000);
      const exp = iat + 3600;
      const viewerDerivedSecret = await sha256Hex(`session:${env.FAMILY_VIEWER_TOKEN}`);

      // (a) v2 {role:'admin'} forged with viewer-derived key -> 401 & /auth/me authenticated:false
      const forgedAdminCookie = await forgeV2Cookie(viewerDerivedSecret, {
        v: 2,
        role: 'admin',
        iat,
        exp,
      });
      const adminOverviewForged = await callApi(env, '/api/v1/admin/overview', {
        headers: { Cookie: forgedAdminCookie },
        nowMs,
      });
      assert.equal(adminOverviewForged.res.status, 401);

      const createMemberForged = await callApi(env, '/api/v1/admin/members', {
        method: 'POST',
        headers: { Cookie: forgedAdminCookie },
        body: { member_id: 'evil', display_name: 'Evil' },
        nowMs,
      });
      assert.equal(createMemberForged.res.status, 401);

      const meForged = await callApi(env, '/api/v1/auth/me', {
        headers: { Cookie: forgedAdminCookie },
        nowMs,
      });
      assert.equal(meForged.res.status, 200);
      assert.equal(meForged.json.authenticated, false);
      assert.equal(meForged.json.role, null);

      // (b) Same key signing {role:'viewer'} -> still valid viewer, summary returns 200
      const validViewerCookie = await forgeV2Cookie(viewerDerivedSecret, {
        v: 2,
        role: 'viewer',
        iat,
        exp,
      });
      const summaryViewer = await callApi(env, '/api/v1/dashboard/summary', {
        headers: { Cookie: validViewerCookie },
        nowMs,
      });
      assert.equal(summaryViewer.res.status, 200);
      assert.equal(summaryViewer.json.meta.role, 'viewer');

      // (c) Real admin login -> 200; rotating FAMILY_ADMIN_TOKEN invalidates the cookie -> 401
      const adminLogin = await callApi(env, '/api/v1/auth/login', {
        method: 'POST',
        body: { token: env.FAMILY_ADMIN_TOKEN },
        nowMs,
      });
      assert.equal(adminLogin.res.status, 200);
      assert.equal(adminLogin.json.role, 'admin');
      const adminCookiePair = adminLogin.res.headers.get('Set-Cookie').split(';')[0];

      const adminOk = await callApi(env, '/api/v1/admin/overview', {
        headers: { Cookie: adminCookiePair },
        nowMs,
      });
      assert.equal(adminOk.res.status, 200);

      const rotatedEnv = { ...env, FAMILY_ADMIN_TOKEN: 'rotated-admin-token-9999' };
      const adminAfterRotation = await callApi(rotatedEnv, '/api/v1/admin/overview', {
        headers: { Cookie: adminCookiePair },
        nowMs,
      });
      assert.equal(adminAfterRotation.res.status, 401);

      // (d) Legacy v1 cookie still accepted as viewer
      const legacyV1Val = await signLegacyV1SessionValue(env, exp);
      const legacyMe = await callApi(env, '/api/v1/auth/me', {
        headers: { Cookie: `agy_family_session=${legacyV1Val}` },
        nowMs,
      });
      assert.equal(legacyMe.res.status, 200);
      assert.equal(legacyMe.json.authenticated, true);
      assert.equal(legacyMe.json.role, 'viewer');

      // (e) With SESSION_SIGNING_SECRET set, cookie claiming admin signed with secret alone -> 401
      const secretEnv = { ...env, SESSION_SIGNING_SECRET: 'dedicated-session-secret-xyz' };
      const forgedWithSecretOnly = await forgeV2Cookie(secretEnv.SESSION_SIGNING_SECRET, {
        v: 2,
        role: 'admin',
        iat,
        exp,
      });
      const adminWithSecretOnly = await callApi(secretEnv, '/api/v1/admin/overview', {
        headers: { Cookie: forgedWithSecretOnly },
        nowMs,
      });
      assert.equal(adminWithSecretOnly.res.status, 401);

      // But real admin login under SESSION_SIGNING_SECRET succeeds
      const realSecretLogin = await callApi(secretEnv, '/api/v1/auth/login', {
        method: 'POST',
        body: { token: secretEnv.FAMILY_ADMIN_TOKEN },
        nowMs,
      });
      const realSecretCookie = realSecretLogin.res.headers.get('Set-Cookie').split(';')[0];
      const adminSecretOk = await callApi(secretEnv, '/api/v1/admin/overview', {
        headers: { Cookie: realSecretCookie },
        nowMs,
      });
      assert.equal(adminSecretOk.res.status, 200);
    } finally {
      env.DB.close();
    }
  });
});

describe('FIX-02: Ingest Clock Skew, Staleness, Self-Heal, Normalization & Validation', () => {
  it('handles future observed_at, skew clamping, self-heal, server staleness, model dedup, pool_family, weekly<5h, member stale protection, reset=0, and safe-int', async () => {
    const env = createTestEnv();
    try {
      await seedMember(env, { memberId: 'alice', displayName: 'Alice', token: 'tok_alice' });
      const auth = { Authorization: 'Bearer tok_alice' };
      const nowMs = T0_MS + 12 * HOUR_MS;

      // 1. Seed a valid baseline snapshot + auto capacity
      const baseRes = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs,
        body: makeIngestBody({
          quota_snapshot: {
            observed_at_ms: nowMs - 60_000,
            is_stale: false,
            tier: {
              tier_id: 'x'.repeat(100),
              tier_name: 'y'.repeat(100),
              tier_multiplier: 20,
              plan_name: 'z'.repeat(100),
            },
            pools: [
              {
                pool_key: 'gemini',
                pool_family: 'Claude & GPT', // spoofed pool_family must be ignored
                remaining_5h_pct: 80,
                reset_5h_ms: 0, // must normalize to null
                remaining_weekly_pct: 75,
                reset_weekly_ms: 0, // must normalize to null and NOT open cycle
                rate_estimate: {
                  eq_full_5h_usd: 550,
                  eq_full_weekly_usd: 2200,
                  samples_5h: 10,
                  samples_weekly: 10,
                  source_5h: 'calibrated',
                  source_weekly: 'calibrated',
                },
              },
            ],
          },
        }),
      });
      assert.equal(baseRes.res.status, 200);
      assert.equal(baseRes.json.cycles_opened.length, 0);
      assert.equal(baseRes.json.quota_ignored_reason, undefined);

      const baseShared = await env.DB.prepare(
        'SELECT pool_family, reset_5h_ms, reset_weekly_ms, tier_id, tier_name, plan_name FROM shared_quota_state WHERE pool_key = ?',
      )
        .bind('gemini')
        .first();
      assert.equal(baseShared.pool_family, 'Gemini');
      assert.equal(baseShared.reset_5h_ms, null);
      assert.equal(baseShared.reset_weekly_ms, null);
      assert.equal(baseShared.tier_id.length, 64);
      assert.equal(baseShared.tier_name.length, 64);
      assert.equal(baseShared.plan_name.length, 64);

      // 2. observed_at now+8h -> 200 with quota_ignored_reason, shared & capacity unchanged
      const futureRes = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs,
        body: makeIngestBody({
          quota_snapshot: {
            observed_at_ms: nowMs + 8 * HOUR_MS,
            is_stale: false,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 10,
                reset_5h_ms: null,
                remaining_weekly_pct: 10,
                reset_weekly_ms: null,
                rate_estimate: {
                  eq_full_5h_usd: 99,
                  eq_full_weekly_usd: 199,
                  samples_5h: 20,
                  samples_weekly: 20,
                  source_5h: 'calibrated',
                  source_weekly: 'calibrated',
                },
              },
            ],
          },
        }),
      });
      assert.equal(futureRes.res.status, 200);
      assert.equal(futureRes.json.quota_ignored_reason, 'future_observed_at');
      assert.deepEqual(futureRes.json.pools_updated, []);
      const sharedAfterFuture = await env.DB.prepare(
        'SELECT remaining_weekly_pct, observed_at_ms FROM shared_quota_state WHERE pool_key = ?',
      )
        .bind('gemini')
        .first();
      assert.equal(sharedAfterFuture.remaining_weekly_pct, 75);
      const capAfterFuture = await env.DB.prepare(
        'SELECT auto_eq_full_weekly_usd FROM pool_capacity_state WHERE pool_key = ?',
      )
        .bind('gemini')
        .first();
      assert.equal(capAfterFuture.auto_eq_full_weekly_usd, 2200);

      // 3. observed_at now+5min -> clamped to nowMs
      const clampRes = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs,
        body: makeIngestBody({
          quota_snapshot: {
            observed_at_ms: nowMs + 5 * 60_000,
            is_stale: false,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 79,
                reset_5h_ms: null,
                remaining_weekly_pct: 74,
                reset_weekly_ms: null,
              },
            ],
          },
        }),
      });
      assert.equal(clampRes.res.status, 200);
      const sharedClamped = await env.DB.prepare(
        'SELECT observed_at_ms, remaining_weekly_pct FROM shared_quota_state WHERE pool_key = ?',
      )
        .bind('gemini')
        .first();
      assert.equal(sharedClamped.observed_at_ms, nowMs);
      assert.equal(sharedClamped.remaining_weekly_pct, 74);

      // 4. Newer stale member snapshot must NOT overwrite fresh member snapshot
      const staleMemberRes = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: nowMs + 60_000,
        body: makeIngestBody({
          quota_snapshot: {
            observed_at_ms: nowMs + 60_000,
            is_stale: true,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 5,
                reset_5h_ms: null,
                remaining_weekly_pct: 5,
                reset_weekly_ms: null,
              },
            ],
          },
        }),
      });
      assert.equal(staleMemberRes.res.status, 200);
      const memberSnap = await env.DB.prepare(
        'SELECT remaining_weekly_pct, is_stale FROM member_quota_snapshots WHERE member_id = ? AND pool_key = ?',
      )
        .bind('alice', 'gemini')
        .first();
      assert.equal(memberSnap.remaining_weekly_pct, 74);
      assert.equal(memberSnap.is_stale, 0);

      // 5. Server-side staleness: is_stale:false with observed_at now-7h -> stored is_stale=1 and NO capacity write
      const oldObservedRes = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: nowMs + 10 * HOUR_MS,
        body: makeIngestBody({
          quota_snapshot: {
            observed_at_ms: nowMs + 3 * HOUR_MS, // 7h old relative to nowMs+10h
            is_stale: false,
            pools: [
              {
                pool_key: 'claude_gpt',
                remaining_5h_pct: 50,
                reset_5h_ms: null,
                remaining_weekly_pct: 60,
                reset_weekly_ms: null,
                rate_estimate: {
                  eq_full_5h_usd: 30,
                  eq_full_weekly_usd: 60,
                  samples_5h: 10,
                  samples_weekly: 10,
                  source_5h: 'calibrated',
                  source_weekly: 'calibrated',
                },
              },
            ],
          },
        }),
      });
      assert.equal(oldObservedRes.res.status, 200);
      const oldShared = await env.DB.prepare(
        'SELECT is_stale FROM shared_quota_state WHERE pool_key = ?',
      )
        .bind('claude_gpt')
        .first();
      assert.equal(oldShared.is_stale, 1);
      const oldCap = await env.DB.prepare(
        'SELECT auto_eq_full_weekly_usd FROM pool_capacity_state WHERE pool_key = ?',
      )
        .bind('claude_gpt')
        .first();
      assert.equal(oldCap?.auto_eq_full_weekly_usd ?? null, null);

      // 6. weekly < 5h in rate_estimate -> capacity unchanged
      const invertedCapRes = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: nowMs + 10 * HOUR_MS,
        body: makeIngestBody({
          quota_snapshot: {
            observed_at_ms: nowMs + 10 * HOUR_MS,
            is_stale: false,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 70,
                reset_5h_ms: null,
                remaining_weekly_pct: 70,
                reset_weekly_ms: null,
                rate_estimate: {
                  eq_full_5h_usd: 1500,
                  eq_full_weekly_usd: 800, // weekly < 5h!
                  samples_5h: 20,
                  samples_weekly: 20,
                  source_5h: 'calibrated',
                  source_weekly: 'calibrated',
                },
              },
            ],
          },
        }),
      });
      assert.equal(invertedCapRes.res.status, 200);
      const capAfterInverted = await env.DB.prepare(
        'SELECT auto_eq_full_5h_usd, auto_eq_full_weekly_usd FROM pool_capacity_state WHERE pool_key = ?',
      )
        .bind('gemini')
        .first();
      assert.equal(capAfterInverted.auto_eq_full_5h_usd, 550);
      assert.equal(capAfterInverted.auto_eq_full_weekly_usd, 2200);

      // 7. Self-heal: seeded future rows in shared, member, and capacity are overwritten by a fresh ingest
      const farFuture = nowMs + 100 * HOUR_MS;
      await env.DB.prepare('UPDATE shared_quota_state SET observed_at_ms = ?, remaining_weekly_pct = 1 WHERE pool_key = ?')
        .bind(farFuture, 'gemini')
        .run();
      await env.DB.prepare('UPDATE member_quota_snapshots SET observed_at_ms = ?, remaining_weekly_pct = 1 WHERE member_id = ? AND pool_key = ?')
        .bind(farFuture, 'alice', 'gemini')
        .run();
      await env.DB.prepare('UPDATE pool_capacity_state SET auto_observed_at_ms = ?, auto_eq_full_weekly_usd = 9999 WHERE pool_key = ?')
        .bind(farFuture, 'gemini')
        .run();

      const healNow = nowMs + 11 * HOUR_MS;
      const healRes = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: healNow,
        body: makeIngestBody({
          quota_snapshot: {
            observed_at_ms: healNow,
            is_stale: false,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 66,
                reset_5h_ms: null,
                remaining_weekly_pct: 68,
                reset_weekly_ms: null,
                rate_estimate: {
                  eq_full_5h_usd: 580,
                  eq_full_weekly_usd: 2300,
                  samples_5h: 12,
                  samples_weekly: 12,
                  source_5h: 'calibrated',
                  source_weekly: 'calibrated',
                },
              },
            ],
          },
        }),
      });
      assert.equal(healRes.res.status, 200);
      const healedShared = await env.DB.prepare('SELECT observed_at_ms, remaining_weekly_pct FROM shared_quota_state WHERE pool_key = ?')
        .bind('gemini')
        .first();
      assert.equal(healedShared.observed_at_ms, healNow);
      assert.equal(healedShared.remaining_weekly_pct, 68);
      const healedMember = await env.DB.prepare('SELECT observed_at_ms, remaining_weekly_pct FROM member_quota_snapshots WHERE member_id = ? AND pool_key = ?')
        .bind('alice', 'gemini')
        .first();
      assert.equal(healedMember.observed_at_ms, healNow);
      assert.equal(healedMember.remaining_weekly_pct, 68);
      const healedCap = await env.DB.prepare('SELECT auto_observed_at_ms, auto_eq_full_weekly_usd FROM pool_capacity_state WHERE pool_key = ?')
        .bind('gemini')
        .first();
      assert.equal(healedCap.auto_observed_at_ms, healNow);
      assert.equal(healedCap.auto_eq_full_weekly_usd, 2300);

      // 8. Future bucket_start_ms (now + 3h) -> 400 INVALID_PAYLOAD
      const futureBucketRes = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs,
        body: makeIngestBody({
          hourly: [
            {
              bucket_hour: '2026-12-10 15:00',
              bucket_start_ms: nowMs + 3 * HOUR_MS,
              report_date: '2026-12-10',
              totals: {
                calls: 1,
                sessions: 1,
                input_tokens: 10,
                cache_read_tokens: 0,
                output_tokens: 10,
                thinking_tokens: 0,
                total_tokens: 20,
                cost_usd: 0.01,
                saved_cost_usd: 0,
                unpriced_calls: 0,
              },
              models: [],
            },
          ],
        }),
      });
      assert.equal(futureBucketRes.res.status, 400);
      assert.equal(futureBucketRes.json.error.code, 'INVALID_PAYLOAD');
      assert.match(futureBucketRes.json.error.message, /future/i);

      // 9. Duplicate models after trim ['sonnet', ' sonnet '] -> 400 (NOT 500)
      const dupModelRes = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs,
        body: makeIngestBody({
          hourly: [
            {
              bucket_hour: '2026-12-10 12:00',
              bucket_start_ms: nowMs,
              report_date: '2026-12-10',
              totals: {
                calls: 2,
                sessions: 1,
                input_tokens: 20,
                cache_read_tokens: 0,
                output_tokens: 20,
                thinking_tokens: 0,
                total_tokens: 40,
                cost_usd: 0.02,
                saved_cost_usd: 0,
                unpriced_calls: 0,
              },
              models: [
                {
                  model_id: 'sonnet',
                  model_short: 'sonnet',
                  pool_key: 'claude_gpt',
                  calls: 1,
                  input_tokens: 10,
                  cache_read_tokens: 0,
                  output_tokens: 10,
                  thinking_tokens: 0,
                  total_tokens: 20,
                  cost_usd: 0.01,
                  saved_cost_usd: 0,
                  unpriced_calls: 0,
                },
                {
                  model_id: ' sonnet ',
                  model_short: 'sonnet',
                  pool_key: 'claude_gpt',
                  calls: 1,
                  input_tokens: 10,
                  cache_read_tokens: 0,
                  output_tokens: 10,
                  thinking_tokens: 0,
                  total_tokens: 20,
                  cost_usd: 0.01,
                  saved_cost_usd: 0,
                  unpriced_calls: 0,
                },
              ],
            },
          ],
        }),
      });
      assert.equal(dupModelRes.res.status, 400);
      assert.equal(dupModelRes.json.error.code, 'INVALID_PAYLOAD');

      // 10. Unsafe integer total_tokens: 2**60 -> 400
      const unsafeIntRes = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs,
        body: makeIngestBody({
          hourly: [
            {
              bucket_hour: '2026-12-10 12:00',
              bucket_start_ms: nowMs,
              report_date: '2026-12-10',
              totals: {
                calls: 1,
                sessions: 1,
                input_tokens: 10,
                cache_read_tokens: 0,
                output_tokens: 10,
                thinking_tokens: 0,
                total_tokens: 2 ** 60,
                cost_usd: 0.01,
                saved_cost_usd: 0,
                unpriced_calls: 0,
              },
              models: [],
            },
          ],
        }),
      });
      assert.equal(unsafeIntRes.res.status, 400);
      assert.equal(unsafeIntRes.json.error.code, 'INVALID_PAYLOAD');
    } finally {
      env.DB.close();
    }
  });
});

describe('FIX-03: Closed Cycle Official Quota Nulling & Tracking Start Guard', () => {
  it('returns null official quota fields for closed cycles and rejects tracking_start_ms >= closed Cycle #1 end', async () => {
    const env = createTestEnv();
    try {
      await seedMember(env, { memberId: 'alice', displayName: 'Alice', token: 'tok_alice' });
      const memberAuth = { Authorization: 'Bearer tok_alice' };
      const adminAuth = { Authorization: `Bearer ${env.FAMILY_ADMIN_TOKEN}` };
      const viewerAuth = { Authorization: `Bearer ${env.FAMILY_VIEWER_TOKEN}` };
      const nowMs = T0_MS + 10 * HOUR_MS;

      // Seed live shared quota
      await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: memberAuth,
        nowMs,
        body: makeIngestBody({
          quota_snapshot: {
            observed_at_ms: nowMs,
            is_stale: false,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 80,
                reset_5h_ms: null,
                remaining_weekly_pct: 60,
                reset_weekly_ms: null,
              },
            ],
          },
        }),
      });

      // Active Cycle #1 sync still works before closing
      const activeShiftMs = T0_MS + 1 * HOUR_MS;
      const activeShift = await callApi(env, '/api/v1/admin/settings', {
        method: 'PUT',
        headers: adminAuth,
        nowMs,
        body: { tracking_start_ms: activeShiftMs },
      });
      assert.equal(activeShift.res.status, 200);
      const activeCycle1 = await env.DB.prepare(
        "SELECT cycle_id, cycle_start_ms FROM quota_cycles WHERE pool_key = 'gemini' AND cycle_number = 1",
      ).first();
      assert.equal(activeCycle1.cycle_start_ms, activeShiftMs);

      // Manually reset gemini -> closes Cycle #1 at resetAtMs, opens Cycle #2
      const resetAtMs = T0_MS + 8 * HOUR_MS;
      const resetRes = await callApi(env, '/api/v1/cycles/reset', {
        method: 'POST',
        headers: adminAuth,
        nowMs,
        body: { scope: 'pool', pool_key: 'gemini', reset_at_ms: resetAtMs },
      });
      assert.equal(resetRes.res.status, 200);
      const activeCycle2Id = resetRes.json.cycles_opened[0].cycle_id;

      // Summary for closed Cycle #1 -> official_used_pct, official_remaining_pct, unattributed_used_pct are null
      const closedSummary = await callApi(
        env,
        `/api/v1/dashboard/summary?cycle_id=${activeCycle1.cycle_id}`,
        { headers: viewerAuth, nowMs },
      );
      assert.equal(closedSummary.res.status, 200);
      const closedPool = closedSummary.json.quota_allocation.pools.find((p) => p.pool_key === 'gemini');
      assert.equal(closedPool.official_used_pct, null);
      assert.equal(closedPool.official_remaining_pct, null);
      assert.equal(closedPool.unattributed_used_pct, null);

      // Summary for active Cycle #2 -> still returns numbers
      const activeSummary = await callApi(
        env,
        `/api/v1/dashboard/summary?cycle_id=${activeCycle2Id}`,
        { headers: viewerAuth, nowMs },
      );
      assert.equal(activeSummary.res.status, 200);
      const activePool = activeSummary.json.quota_allocation.pools.find((p) => p.pool_key === 'gemini');
      assert.equal(activePool.official_remaining_pct, 60);
      assert.equal(activePool.official_used_pct, 40);
      assert.equal(typeof activePool.unattributed_used_pct, 'number');

      // Attempting to invert tracking_start_ms (>= closed Cycle #1 end) -> 409 CONFLICT and DB unchanged
      const conflictRes = await callApi(env, '/api/v1/admin/settings', {
        method: 'PUT',
        headers: adminAuth,
        nowMs,
        body: { tracking_start_ms: resetAtMs + 60_000 },
      });
      assert.equal(conflictRes.res.status, 409);
      assert.equal(conflictRes.json.error.code, 'CONFLICT');

      const cycle1After = await env.DB.prepare(
        'SELECT cycle_start_ms, cycle_end_ms FROM quota_cycles WHERE cycle_id = ?',
      )
        .bind(activeCycle1.cycle_id)
        .first();
      assert.equal(cycle1After.cycle_start_ms, activeShiftMs);
      assert.equal(cycle1After.cycle_end_ms, resetAtMs);
      const settingAfter = await env.DB.prepare(
        "SELECT value FROM app_settings WHERE key = 'tracking_start_ms'",
      ).first();
      assert.equal(Number(settingAfter.value), activeShiftMs);
    } finally {
      env.DB.close();
    }
  });
});

describe('FIX-11 (Worker): release_download_url Userinfo Rejection & Canonicalization', () => {
  it('rejects https URLs with userinfo and stores canonical u.href for valid GitHub releases URLs', async () => {
    const env = createTestEnv();
    try {
      const adminAuth = { Authorization: `Bearer ${env.FAMILY_ADMIN_TOKEN}` };
      const nowMs = T0_MS + 10 * HOUR_MS;

      const userinfoRes = await callApi(env, '/api/v1/admin/settings', {
        method: 'PUT',
        headers: adminAuth,
        nowMs,
        body: { release_download_url: 'https://github.com@evil.invalid/x.zip' },
      });
      assert.equal(userinfoRes.res.status, 400);
      assert.equal(userinfoRes.json.error.code, 'INVALID_PAYLOAD');

      const userPassRes = await callApi(env, '/api/v1/admin/settings', {
        method: 'PUT',
        headers: adminAuth,
        nowMs,
        body: { release_download_url: 'https://user:pass@evil.invalid/x.zip' },
      });
      assert.equal(userPassRes.res.status, 400);

      const goodUrl = 'https://github.com/example-org/agy-family-quota/releases/download/v1.3.0/agy-family-client-v1.3.0.zip';
      const goodRes = await callApi(env, '/api/v1/admin/settings', {
        method: 'PUT',
        headers: adminAuth,
        nowMs,
        body: { release_download_url: goodUrl },
      });
      assert.equal(goodRes.res.status, 200);
      assert.equal(goodRes.json.settings.release_download_url, new URL(goodUrl).href);
    } finally {
      env.DB.close();
    }
  });
});

describe('Round-4.5 Surgical Fixes (Bypass 2A & 2B in FIX-02)', () => {
  it('blocks merged weekly < 5h inversion on partial rate_estimate updates (Bypass 2A) and discards poisoned future halves on partial self-heal (Bypass 2B)', async () => {
    const env = createTestEnv();
    try {
      await seedMember(env, { memberId: 'alice', displayName: 'Alice', token: 'tok_alice' });
      const auth = { Authorization: 'Bearer tok_alice' };
      const nowMs = T0_MS + 12 * HOUR_MS;

      // Seed valid baseline: 5h=600, weekly=2400
      const initRes = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs,
        body: makeIngestBody({
          quota_snapshot: {
            observed_at_ms: nowMs,
            is_stale: false,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 80,
                reset_5h_ms: null,
                remaining_weekly_pct: 80,
                reset_weekly_ms: null,
                rate_estimate: {
                  eq_full_5h_usd: 600,
                  eq_full_weekly_usd: 2400,
                  samples_5h: 10,
                  samples_weekly: 10,
                  source_5h: 'calibrated',
                  source_weekly: 'calibrated',
                },
              },
            ],
          },
        }),
      });
      assert.equal(initRes.res.status, 200);

      // Bypass 2A (case 1): partial 5h-only update with eq_full_5h_usd: 5000 (> existing weekly 2400) -> MUST NOT persist
      const partialRes1 = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: nowMs + 60_000,
        body: makeIngestBody({
          quota_snapshot: {
            observed_at_ms: nowMs + 60_000,
            is_stale: false,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 79,
                reset_5h_ms: null,
                remaining_weekly_pct: 79,
                reset_weekly_ms: null,
                rate_estimate: {
                  eq_full_5h_usd: 5000,
                  eq_full_weekly_usd: null,
                  samples_5h: 15,
                  source_5h: 'calibrated',
                },
              },
            ],
          },
        }),
      });
      assert.equal(partialRes1.res.status, 200);
      let cap = await env.DB.prepare(
        'SELECT auto_eq_full_5h_usd, auto_eq_full_weekly_usd FROM pool_capacity_state WHERE pool_key = ?',
      )
        .bind('gemini')
        .first();
      assert.equal(cap.auto_eq_full_5h_usd, 600);
      assert.equal(cap.auto_eq_full_weekly_usd, 2400);

      // Bypass 2A (case 2): out-of-range weekly (0.5 -> null) paired with 5h=3000 (> existing weekly 2400) -> MUST NOT persist
      const partialRes2 = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: nowMs + 120_000,
        body: makeIngestBody({
          quota_snapshot: {
            observed_at_ms: nowMs + 120_000,
            is_stale: false,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 78,
                reset_5h_ms: null,
                remaining_weekly_pct: 78,
                reset_weekly_ms: null,
                rate_estimate: {
                  eq_full_5h_usd: 3000,
                  eq_full_weekly_usd: 0.5,
                  samples_5h: 15,
                  samples_weekly: 15,
                  source_5h: 'calibrated',
                  source_weekly: 'calibrated',
                },
              },
            ],
          },
        }),
      });
      assert.equal(partialRes2.res.status, 200);
      cap = await env.DB.prepare(
        'SELECT auto_eq_full_5h_usd, auto_eq_full_weekly_usd FROM pool_capacity_state WHERE pool_key = ?',
      )
        .bind('gemini')
        .first();
      assert.equal(cap.auto_eq_full_5h_usd, 600);
      assert.equal(cap.auto_eq_full_weekly_usd, 2400);

      // Bypass 2B: future-poisoned row healed by a fresh 5h-only ingest -> MUST discard poisoned weekly half (null, not 88888)
      const farFuture = nowMs + 100 * HOUR_MS;
      await env.DB.prepare(
        `UPDATE pool_capacity_state
         SET auto_observed_at_ms = ?, auto_eq_full_5h_usd = 99999, auto_eq_full_weekly_usd = 88888,
             auto_source_weekly = 'calibrated', auto_samples_weekly = 99
         WHERE pool_key = ?`,
      )
        .bind(farFuture, 'gemini')
        .run();

      const healTime = nowMs + 180_000;
      const healPartialRes = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: healTime,
        body: makeIngestBody({
          quota_snapshot: {
            observed_at_ms: healTime,
            is_stale: false,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 77,
                reset_5h_ms: null,
                remaining_weekly_pct: 77,
                reset_weekly_ms: null,
                rate_estimate: {
                  eq_full_5h_usd: 610,
                  eq_full_weekly_usd: null,
                  samples_5h: 20,
                  source_5h: 'calibrated',
                },
              },
            ],
          },
        }),
      });
      assert.equal(healPartialRes.res.status, 200);
      const healedCap = await env.DB.prepare(
        'SELECT auto_observed_at_ms, auto_eq_full_5h_usd, auto_eq_full_weekly_usd, auto_source_weekly, auto_samples_weekly FROM pool_capacity_state WHERE pool_key = ?',
      )
        .bind('gemini')
        .first();
      assert.equal(healedCap.auto_observed_at_ms, healTime);
      assert.equal(healedCap.auto_eq_full_5h_usd, 610);
      assert.equal(healedCap.auto_eq_full_weekly_usd, null);
      assert.equal(healedCap.auto_source_weekly, null);
      assert.equal(healedCap.auto_samples_weekly, 0);
    } finally {
      env.DB.close();
    }
  });
});
