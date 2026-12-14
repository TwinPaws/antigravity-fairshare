import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { sha256Hex, signLegacyV1SessionValue } from '../src/auth.js';
import { handleRequest } from '../src/index.js';
import { normalizeReleaseSha256 } from '../src/utils.js';
import {
  buildCreateMemberSql,
  buildMemberConfig,
  generateToken,
  sha256Hex as cliSha256Hex,
} from '../scripts/manage-members.mjs';
import { D1DatabaseShim, createTestEnv } from './d1-shim.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_002_PATH = path.resolve(__dirname, '..', 'migrations', '002_quota_shares_and_admin.sql');

const BASE_URL = 'https://quota.example.com';
const HOUR_MS = 3600000;
const DAY_MS = 86400000;
// 2026-12-10T00:00:00+08:00 (activation cutoff)
const T0_MS = 1796832000000;

async function seedMember(
  env,
  { memberId, displayName, color = '#3b82f6', token, active = 1, quotaShares = 5 },
) {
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
    sent_at_ms: T0_MS + 14 * HOUR_MS,
    device: {
      device_id: 'win-pc-8f3a1c2d',
      device_label: 'Office-Win',
      os: 'win32',
      is_ephemeral: false,
      account_mode: 'verified_account',
      collector_version: '1.0.0',
      usage_monitor_version: '1.6.2',
      sync_status: 'ok',
      sync_note: null,
      ...(overrides.device || {}),
    },
    hourly:
      overrides.hourly !== undefined
        ? overrides.hourly
        : [
            {
              bucket_hour: '2026-12-10 14:00',
              bucket_start_ms: T0_MS + 14 * HOUR_MS,
              report_date: '2026-12-10',
              totals: {
                calls: 18,
                sessions: 2,
                input_tokens: 14500,
                cache_read_tokens: 320000,
                output_tokens: 9200,
                thinking_tokens: 4100,
                total_tokens: 343700,
                cost_usd: 0.4821,
                saved_cost_usd: 0.864,
                unpriced_calls: 0,
              },
              models: [
                {
                  model_id: 'claude-sonnet-4-6',
                  model_short: 'sonnet',
                  pool_key: 'claude_gpt',
                  calls: 12,
                  input_tokens: 10000,
                  cache_read_tokens: 250000,
                  output_tokens: 6200,
                  thinking_tokens: 3100,
                  total_tokens: 266200,
                  cost_usd: 0.398,
                  saved_cost_usd: 0.675,
                  unpriced_calls: 0,
                },
                {
                  model_id: 'gemini-4-argon-high',
                  model_short: 'argon-4-high',
                  pool_key: 'gemini',
                  calls: 6,
                  input_tokens: 4500,
                  cache_read_tokens: 70000,
                  output_tokens: 3000,
                  thinking_tokens: 1000,
                  total_tokens: 77500,
                  cost_usd: 0.0841,
                  saved_cost_usd: 0.189,
                  unpriced_calls: 0,
                },
              ],
            },
          ],
    quota_snapshot: overrides.quota_snapshot !== undefined ? overrides.quota_snapshot : null,
  };
}

async function callApi(env, path, { method = 'GET', headers = {}, body = undefined, nowMs = T0_MS + 15 * HOUR_MS, baseUrl = BASE_URL } = {}) {
  const init = {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  };
  const req = new Request(`${baseUrl}${path}`, init);
  const res = await handleRequest(req, env, null, { nowMs });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // non-JSON asset response
  }
  return { res, text, json };
}

describe('Health, Routing & Static Assets', () => {
  it('returns protocol-compliant GET /api/v1/health with security headers', async () => {
    const env = createTestEnv();
    try {
      const nowMs = T0_MS + 10 * HOUR_MS;
      const { res, json } = await callApi(env, '/api/v1/health', { nowMs });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('Cache-Control'), 'no-store');
      assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
      assert.equal(res.headers.get('X-Frame-Options'), 'DENY');
      assert.deepEqual(json, {
        ok: true,
        service: 'agy-family-quota-monitor',
        schema_version: 1,
        version: '1.4.1',
        latest_collector_version: '1.4.1',
        release_download_url: '',
        release_sha256: null,
        timezone: 'Asia/Shanghai',
        pool_mode: 'shared',
        tracking_start_ms: 1796832000000,
        server_time_ms: nowMs,
      });
    } finally {
      env.DB.close();
    }
  });

  it('falls through to ASSETS for non-API routes and returns 404/405 envelopes for bad API routes', async () => {
    const env = createTestEnv();
    try {
      const asset = await callApi(env, '/index.html');
      assert.equal(asset.res.status, 200);
      assert.equal(asset.text, '<html>SPA:/index.html</html>');
      assert.equal(asset.res.headers.get('X-Content-Type-Options'), 'nosniff');

      const missing = await callApi(env, '/api/v1/unknown');
      assert.equal(missing.res.status, 404);
      assert.equal(missing.json.ok, false);
      assert.equal(missing.json.error.code, 'NOT_FOUND');

      const badMethod = await callApi(env, '/api/v1/ingest', { method: 'GET' });
      assert.equal(badMethod.res.status, 405);
      assert.equal(badMethod.json.ok, false);
    } finally {
      env.DB.close();
    }
  });
});

describe('Viewer & Member Authentication', () => {
  it('supports login cookie (Secure on HTTPS, non-Secure on HTTP), /auth/me, logout, and Bearer token', async () => {
    const env = createTestEnv();
    try {
      const nowMs = T0_MS + 12 * HOUR_MS;

      // /auth/me never returns 401
      const meUnauth = await callApi(env, '/api/v1/auth/me', { nowMs });
      assert.equal(meUnauth.res.status, 200);
      assert.equal(meUnauth.json.authenticated, false);

      // Dashboard rejects unauthenticated request
      const dashUnauth = await callApi(env, '/api/v1/dashboard/summary', { nowMs });
      assert.equal(dashUnauth.res.status, 401);
      assert.equal(dashUnauth.json.error.code, 'UNAUTHORIZED');

      // Wrong token rejected
      const badLogin = await callApi(env, '/api/v1/auth/login', {
        method: 'POST',
        body: { token: 'wrong-token' },
        nowMs,
      });
      assert.equal(badLogin.res.status, 401);

      // Valid login on HTTPS sets Secure HttpOnly cookie
      const loginHttps = await callApi(env, '/api/v1/auth/login', {
        method: 'POST',
        body: { token: env.FAMILY_VIEWER_TOKEN },
        nowMs,
      });
      assert.equal(loginHttps.res.status, 200);
      assert.equal(loginHttps.json.ok, true);
      assert.equal(loginHttps.json.authenticated, true);
      assert.equal(loginHttps.json.expires_at_ms, Math.floor(nowMs / 1000) * 1000 + 2592000 * 1000);
      const setCookie = loginHttps.res.headers.get('Set-Cookie');
      assert.ok(setCookie.includes('agy_family_session='));
      assert.ok(setCookie.includes('HttpOnly'));
      assert.ok(setCookie.includes('SameSite=Lax'));
      assert.ok(setCookie.includes('Max-Age=2592000'));
      assert.ok(setCookie.includes('Secure'));

      const cookiePair = setCookie.split(';')[0];

      // Valid login on local HTTP omits Secure flag
      const loginHttp = await callApi(env, '/api/v1/auth/login', {
        method: 'POST',
        body: { token: env.FAMILY_VIEWER_TOKEN },
        nowMs,
        baseUrl: 'http://127.0.0.1:8787',
      });
      assert.equal(loginHttp.res.status, 200);
      assert.ok(!loginHttp.res.headers.get('Set-Cookie').includes('Secure'));

      // Cookie authenticates /auth/me and /dashboard/summary
      const meAuthed = await callApi(env, '/api/v1/auth/me', {
        headers: { Cookie: cookiePair },
        nowMs,
      });
      assert.equal(meAuthed.json.authenticated, true);

      const dashAuthed = await callApi(env, '/api/v1/dashboard/summary', {
        headers: { Cookie: cookiePair },
        nowMs,
      });
      assert.equal(dashAuthed.res.status, 200);
      assert.equal(dashAuthed.json.ok, true);

      // Tampered cookie rejected
      const dashTampered = await callApi(env, '/api/v1/dashboard/summary', {
        headers: { Cookie: `${cookiePair}x` },
        nowMs,
      });
      assert.equal(dashTampered.res.status, 401);

      // Expired cookie rejected (31 days later)
      const dashExpired = await callApi(env, '/api/v1/dashboard/summary', {
        headers: { Cookie: cookiePair },
        nowMs: nowMs + 31 * DAY_MS,
      });
      assert.equal(dashExpired.res.status, 401);

      // Viewer Bearer token also authenticates dashboard
      const dashBearer = await callApi(env, '/api/v1/dashboard/summary', {
        headers: { Authorization: `Bearer ${env.FAMILY_VIEWER_TOKEN}` },
        nowMs,
      });
      assert.equal(dashBearer.res.status, 200);

      // Logout clears cookie
      const logout = await callApi(env, '/api/v1/auth/logout', { method: 'POST', nowMs });
      assert.equal(logout.res.status, 200);
      assert.equal(logout.json.authenticated, false);
      assert.ok(logout.res.headers.get('Set-Cookie').includes('Max-Age=0'));
    } finally {
      env.DB.close();
    }
  });

  it('rejects inactive or unknown member tokens and derives member_id solely from token', async () => {
    const env = createTestEnv();
    try {
      await seedMember(env, { memberId: 'hajimi', displayName: '哈基米', token: 'tok_hajimi' });
      await seedMember(env, {
        memberId: 'inactive_u',
        displayName: '停用',
        token: 'tok_inactive',
        active: 0,
      });

      const noAuth = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        body: makeIngestBody(),
      });
      assert.equal(noAuth.res.status, 401);

      const inactive = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: { Authorization: 'Bearer tok_inactive' },
        body: makeIngestBody(),
      });
      assert.equal(inactive.res.status, 401);

      // Even if body attempts to spoof member_id, server ignores it and uses token's member_id
      const ok = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: { Authorization: 'Bearer tok_hajimi' },
        body: { ...makeIngestBody(), member_id: 'spoofed_admin' },
      });
      assert.equal(ok.res.status, 200);
      assert.equal(ok.json.member_id, 'hajimi');
    } finally {
      env.DB.close();
    }
  });
});

describe('Ingest Validation & Non-Destructive Ephemeral Multi-Device Merge', () => {
  it('validates schema_version, counters, bucket alignment, and pool_key strictly', async () => {
    const env = createTestEnv();
    try {
      await seedMember(env, { memberId: 'hajimi', displayName: '哈基米', token: 'tok_h' });
      const auth = { Authorization: 'Bearer tok_h' };

      const badCases = [
        { ...makeIngestBody(), schema_version: 2 },
        makeIngestBody({ device: { device_id: 'bad id!' } }),
        makeIngestBody({ device: { os: 'freebsd' } }),
        makeIngestBody({
          hourly: [
            {
              ...makeIngestBody().hourly[0],
              bucket_start_ms: T0_MS + 1234, // not divisible by 3600000
            },
          ],
        }),
        makeIngestBody({
          hourly: [
            {
              ...makeIngestBody().hourly[0],
              totals: { ...makeIngestBody().hourly[0].totals, calls: -1 },
            },
          ],
        }),
        makeIngestBody({
          hourly: [
            {
              ...makeIngestBody().hourly[0],
              models: [{ ...makeIngestBody().hourly[0].models[0], pool_key: 'invalid_pool' }],
            },
          ],
        }),
        makeIngestBody({
          quota_snapshot: {
            observed_at_ms: T0_MS + HOUR_MS,
            is_stale: false,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 120,
                reset_5h_ms: null,
                remaining_weekly_pct: 50,
                reset_weekly_ms: null,
              },
            ],
          },
        }),
      ];

      for (const payload of badCases) {
        const res = await callApi(env, '/api/v1/ingest', {
          method: 'POST',
          headers: auth,
          body: payload,
        });
        assert.equal(res.res.status, 400);
        assert.equal(res.json.ok, false);
        assert.equal(res.json.error.code, 'INVALID_PAYLOAD');
      }
    } finally {
      env.DB.close();
    }
  });

  it('preserves omitted hours and merges multiple ephemeral Colab containers without overwrite', async () => {
    const env = createTestEnv();
    try {
      await seedMember(env, { memberId: 'alice', displayName: 'Alice', token: 'tok_alice' });
      const auth = { Authorization: 'Bearer tok_alice' };

      // 1. Persistent PC uploads Hour 10
      const h10 = makeIngestBody({
        device: { device_id: 'win-pc-01', device_label: 'Alice-PC', os: 'win32', is_ephemeral: false },
        hourly: [
          {
            bucket_hour: '2026-12-10 10:00',
            bucket_start_ms: T0_MS + 10 * HOUR_MS,
            report_date: '2026-12-10',
            totals: {
              calls: 5,
              sessions: 1,
              input_tokens: 1000,
              cache_read_tokens: 4000,
              output_tokens: 500,
              thinking_tokens: 100,
              total_tokens: 5500,
              cost_usd: 0.1,
              saved_cost_usd: 0.2,
              unpriced_calls: 0,
            },
            models: [
              {
                model_id: 'claude-sonnet-4-6',
                model_short: 'sonnet',
                pool_key: 'claude_gpt',
                calls: 5,
                input_tokens: 1000,
                cache_read_tokens: 4000,
                output_tokens: 500,
                thinking_tokens: 100,
                total_tokens: 5500,
                cost_usd: 0.1,
                saved_cost_usd: 0.2,
                unpriced_calls: 0,
              },
            ],
          },
        ],
      });
      let res = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        body: h10,
        nowMs: T0_MS + 10 * HOUR_MS + 60000,
      });
      assert.equal(res.res.status, 200);

      // 2. Persistent PC uploads Hour 11 ONLY — Hour 10 must remain untouched!
      const h11 = makeIngestBody({
        device: { device_id: 'win-pc-01', device_label: 'Alice-PC', os: 'win32', is_ephemeral: false },
        hourly: [
          {
            bucket_hour: '2026-12-10 11:00',
            bucket_start_ms: T0_MS + 11 * HOUR_MS,
            report_date: '2026-12-10',
            totals: {
              calls: 3,
              sessions: 1,
              input_tokens: 600,
              cache_read_tokens: 2400,
              output_tokens: 300,
              thinking_tokens: 50,
              total_tokens: 3300,
              cost_usd: 0.06,
              saved_cost_usd: 0.12,
              unpriced_calls: 0,
            },
            models: [
              {
                model_id: 'claude-sonnet-4-6',
                model_short: 'sonnet',
                pool_key: 'claude_gpt',
                calls: 3,
                input_tokens: 600,
                cache_read_tokens: 2400,
                output_tokens: 300,
                thinking_tokens: 50,
                total_tokens: 3300,
                cost_usd: 0.06,
                saved_cost_usd: 0.12,
                unpriced_calls: 0,
              },
            ],
          },
        ],
      });
      res = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        body: h11,
        nowMs: T0_MS + 11 * HOUR_MS + 60000,
      });
      assert.equal(res.res.status, 200);

      // 3. Ephemeral Colab container #1 uploads Hour 10
      const colab1 = makeIngestBody({
        device: {
          device_id: 'colab-20261210-aaa111',
          device_label: 'Colab (Ubuntu)',
          os: 'linux',
          is_ephemeral: true,
        },
        hourly: [
          {
            bucket_hour: '2026-12-10 10:00',
            bucket_start_ms: T0_MS + 10 * HOUR_MS,
            report_date: '2026-12-10',
            totals: {
              calls: 4,
              sessions: 1,
              input_tokens: 2000,
              cache_read_tokens: 8000,
              output_tokens: 1000,
              thinking_tokens: 200,
              total_tokens: 11000,
              cost_usd: 0.2,
              saved_cost_usd: 0.4,
              unpriced_calls: 0,
            },
            models: [
              {
                model_id: 'gemini-4-argon-high',
                model_short: 'argon-4-high',
                pool_key: 'gemini',
                calls: 4,
                input_tokens: 2000,
                cache_read_tokens: 8000,
                output_tokens: 1000,
                thinking_tokens: 200,
                total_tokens: 11000,
                cost_usd: 0.2,
                saved_cost_usd: 0.4,
                unpriced_calls: 0,
              },
            ],
          },
        ],
      });
      await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        body: colab1,
        nowMs: T0_MS + 10 * HOUR_MS + 120000,
      });

      // 4. Ephemeral Colab container #2 ALSO uploads Hour 10 with same device_label
      const colab2 = makeIngestBody({
        device: {
          device_id: 'colab-20261210-bbb222',
          device_label: 'Colab (Ubuntu)',
          os: 'linux',
          is_ephemeral: true,
        },
        hourly: [
          {
            bucket_hour: '2026-12-10 10:00',
            bucket_start_ms: T0_MS + 10 * HOUR_MS,
            report_date: '2026-12-10',
            totals: {
              calls: 2,
              sessions: 1,
              input_tokens: 1000,
              cache_read_tokens: 4000,
              output_tokens: 500,
              thinking_tokens: 100,
              total_tokens: 5500,
              cost_usd: 0.1,
              saved_cost_usd: 0.2,
              unpriced_calls: 0,
            },
            models: [
              {
                model_id: 'gemini-4-argon-high',
                model_short: 'argon-4-high',
                pool_key: 'gemini',
                calls: 2,
                input_tokens: 1000,
                cache_read_tokens: 4000,
                output_tokens: 500,
                thinking_tokens: 100,
                total_tokens: 5500,
                cost_usd: 0.1,
                saved_cost_usd: 0.2,
                unpriced_calls: 0,
              },
            ],
          },
        ],
      });
      const colab2SeenAt = T0_MS + 12 * HOUR_MS;
      await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        body: colab2,
        nowMs: colab2SeenAt,
      });

      // Verify dashboard totals sum all 3 devices across both hours (5+3+4+2 = 14 calls)
      const dash = await callApi(env, '/api/v1/dashboard/summary?range=today', {
        headers: { Authorization: `Bearer ${env.FAMILY_VIEWER_TOKEN}` },
        nowMs: colab2SeenAt,
      });
      assert.equal(dash.res.status, 200);
      assert.equal(dash.json.kpis.calls, 14);
      assert.equal(dash.json.kpis.total_tokens, 5500 + 3300 + 11000 + 5500);
      assert.equal(dash.json.kpis.cost_usd, 0.46);

      // Verify ephemeral Colab containers collapsed into 1 row with ephemeral_session_count = 2
      assert.equal(dash.json.devices.length, 2);
      const colabRow = dash.json.devices.find((d) => d.is_ephemeral);
      assert.ok(colabRow);
      assert.equal(colabRow.device_label, 'Colab (Ubuntu)');
      assert.equal(colabRow.device_id, 'colab-20261210-bbb222');
      assert.equal(colabRow.ephemeral_session_count, 2);
      assert.equal(colabRow.last_seen_at, colab2SeenAt);
      assert.equal(dash.json.members[0].device_count, 2);

      // 5. Re-uploading Hour 10 for win-pc-01 replaces ONLY win-pc-01's Hour 10 models cleanly
      const h10Updated = makeIngestBody({
        device: { device_id: 'win-pc-01', device_label: 'Alice-PC', os: 'win32', is_ephemeral: false },
        hourly: [
          {
            bucket_hour: '2026-12-10 10:00',
            bucket_start_ms: T0_MS + 10 * HOUR_MS,
            report_date: '2026-12-10',
            totals: {
              calls: 7,
              sessions: 2,
              input_tokens: 1400,
              cache_read_tokens: 5600,
              output_tokens: 700,
              thinking_tokens: 140,
              total_tokens: 7700,
              cost_usd: 0.14,
              saved_cost_usd: 0.28,
              unpriced_calls: 0,
            },
            models: [
              {
                model_id: 'claude-opus-4-6',
                model_short: 'opus',
                pool_key: 'claude_gpt',
                calls: 7,
                input_tokens: 1400,
                cache_read_tokens: 5600,
                output_tokens: 700,
                thinking_tokens: 140,
                total_tokens: 7700,
                cost_usd: 0.14,
                saved_cost_usd: 0.28,
                unpriced_calls: 0,
              },
            ],
          },
        ],
      });
      await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        body: h10Updated,
        nowMs: colab2SeenAt + 1000,
      });

      const dashAfterReplace = await callApi(env, '/api/v1/dashboard/summary?range=today', {
        headers: { Authorization: `Bearer ${env.FAMILY_VIEWER_TOKEN}` },
        nowMs: colab2SeenAt + 1000,
      });
      // Calls changed from 5 -> 7 (+2 => 16 total), sonnet in Hour 10 replaced by opus, Hour 11 sonnet + Colab gemini intact!
      assert.equal(dashAfterReplace.json.kpis.calls, 16);
      assert.ok(dashAfterReplace.json.models.some((m) => m.model_id === 'claude-opus-4-6' && m.calls === 7));
      assert.ok(dashAfterReplace.json.models.some((m) => m.model_id === 'claude-sonnet-4-6' && m.calls === 3));
      assert.ok(dashAfterReplace.json.models.some((m) => m.model_id === 'gemini-4-argon-high' && m.calls === 6));
    } finally {
      env.DB.close();
    }
  });
});

describe('Automatic & Manual Weekly Quota Cycle Transitions', () => {
  it('enforces monotonic quota state, ignores stale snapshots, and detects scheduled_reset + bonus_early_reset (including masked via recent_points)', async () => {
    const env = createTestEnv();
    try {
      await seedMember(env, { memberId: 'hajimi', displayName: '哈基米', token: 'tok_h' });
      const auth = { Authorization: 'Bearer tok_h' };

      const t1 = T0_MS + 2 * HOUR_MS;
      const weeklyReset1 = T0_MS + 7 * DAY_MS;

      // Step 1: Initial fresh snapshot (gemini 70%, claude_gpt 60%)
      let res = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: t1,
        body: makeIngestBody({
          hourly: [],
          quota_snapshot: {
            observed_at_ms: t1,
            is_stale: false,
            tier: { tier_id: 'ultra_20x', tier_name: 'Ultra 20x', tier_multiplier: 20, plan_name: 'Google AI Ultra' },
            pools: [
              {
                pool_key: 'gemini',
                pool_family: 'Gemini',
                remaining_5h_pct: 80,
                reset_5h_ms: t1 + 3 * HOUR_MS,
                remaining_weekly_pct: 70,
                reset_weekly_ms: weeklyReset1,
                recent_points: [[t1, 80, 70]],
              },
              {
                pool_key: 'claude_gpt',
                pool_family: 'Claude & GPT',
                remaining_5h_pct: 50,
                reset_5h_ms: t1 + 2 * HOUR_MS,
                remaining_weekly_pct: 60,
                reset_weekly_ms: weeklyReset1,
                recent_points: [[t1, 50, 60]],
              },
            ],
          },
        }),
      });
      assert.equal(res.res.status, 200);
      assert.deepEqual(res.json.pools_updated.sort(), ['claude_gpt', 'gemini']);
      assert.equal(res.json.cycles_opened.length, 0);

      // Step 2: Stale snapshot with 100% MUST NOT overwrite fresh state or open a cycle
      const tStale = t1 + 3 * HOUR_MS;
      res = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: tStale,
        body: makeIngestBody({
          hourly: [],
          quota_snapshot: {
            observed_at_ms: tStale,
            is_stale: true,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 100,
                reset_5h_ms: tStale + 5 * HOUR_MS,
                remaining_weekly_pct: 100,
                reset_weekly_ms: weeklyReset1,
                recent_points: [],
              },
            ],
          },
        }),
      });
      assert.equal(res.json.cycles_opened.length, 0);
      const sharedGem = await env.DB.prepare('SELECT remaining_weekly_pct, is_stale FROM shared_quota_state WHERE pool_key = ?')
        .bind('gemini')
        .first();
      assert.equal(sharedGem.remaining_weekly_pct, 70);
      assert.equal(sharedGem.is_stale, 0);

      // Step 3: Bonus Early Reset on claude_gpt (weeklySuddenResetDrop: 60% -> 95%), pinpointed via recent_points!
      const tBonusExact = t1 + 4 * HOUR_MS;
      const t2 = t1 + 5 * HOUR_MS;
      res = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: t2,
        body: makeIngestBody({
          hourly: [],
          quota_snapshot: {
            observed_at_ms: t2,
            is_stale: false,
            pools: [
              {
                pool_key: 'claude_gpt',
                remaining_5h_pct: 90,
                reset_5h_ms: t2 + 4 * HOUR_MS,
                remaining_weekly_pct: 95,
                reset_weekly_ms: weeklyReset1, // same scheduled reset time!
                recent_points: [
                  [t1 + 3 * HOUR_MS, 45, 55],
                  [tBonusExact, 100, 100],
                  [t2, 90, 95],
                ],
              },
            ],
          },
        }),
      });
      assert.equal(res.res.status, 200);
      assert.equal(res.json.cycles_opened.length, 1);
      assert.equal(res.json.cycles_opened[0].pool_key, 'claude_gpt');
      assert.equal(res.json.cycles_opened[0].open_reason, 'bonus_early_reset');
      assert.equal(res.json.cycles_opened[0].cycle_start_ms, tBonusExact);

      // Step 4: Masked bonus reset on gemini via recent_points (prev=70%, bonus reset to 100% at tMaskBonus, burned back to 72% by t3!)
      const tMaskBefore = t1 + 6 * HOUR_MS;
      const tMaskBonus = t1 + 7 * HOUR_MS;
      const t3 = t1 + 8 * HOUR_MS;
      res = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: t3,
        body: makeIngestBody({
          hourly: [],
          quota_snapshot: {
            observed_at_ms: t3,
            is_stale: false,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 60,
                reset_5h_ms: t3 + 3 * HOUR_MS,
                remaining_weekly_pct: 72, // net delta from 70% is only +2%, masked by heavy usage!
                reset_weekly_ms: weeklyReset1,
                recent_points: [
                  [tMaskBefore, 40, 50],
                  [tMaskBonus, 100, 100],
                  [t3, 60, 72],
                ],
              },
            ],
          },
        }),
      });
      assert.equal(res.res.status, 200);
      assert.equal(res.json.cycles_opened.length, 1);
      assert.equal(res.json.cycles_opened[0].pool_key, 'gemini');
      assert.equal(res.json.cycles_opened[0].open_reason, 'bonus_early_reset');
      assert.equal(res.json.cycles_opened[0].cycle_start_ms, tMaskBonus);

      // Step 5: Scheduled reset when observed_at_ms >= prev.reset_weekly_ms
      const tAfterWeekly = weeklyReset1 + 15 * 60 * 1000;
      const weeklyReset2 = weeklyReset1 + 7 * DAY_MS;
      res = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: tAfterWeekly,
        body: makeIngestBody({
          hourly: [],
          quota_snapshot: {
            observed_at_ms: tAfterWeekly,
            is_stale: false,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 100,
                reset_5h_ms: tAfterWeekly + 5 * HOUR_MS,
                remaining_weekly_pct: 100,
                reset_weekly_ms: weeklyReset2,
                recent_points: [[tAfterWeekly, 100, 100]],
              },
            ],
          },
        }),
      });
      assert.equal(res.res.status, 200);
      assert.equal(res.json.cycles_opened.length, 1);
      assert.equal(res.json.cycles_opened[0].pool_key, 'gemini');
      assert.equal(res.json.cycles_opened[0].open_reason, 'scheduled_reset');
      assert.equal(res.json.cycles_opened[0].cycle_start_ms, weeklyReset1);

      // Step 6: Cooldown check (< 30 min after cycle start) MUST NOT open another cycle
      const tCooldown = weeklyReset1 + 20 * 60 * 1000;
      res = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: tCooldown,
        body: makeIngestBody({
          hourly: [],
          quota_snapshot: {
            observed_at_ms: tCooldown,
            is_stale: false,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 90,
                reset_5h_ms: tCooldown + 5 * HOUR_MS,
                remaining_weekly_pct: 92,
                reset_weekly_ms: weeklyReset2,
                recent_points: [],
              },
            ],
          },
        }),
      });
      assert.equal(res.json.cycles_opened.length, 0);

      // Step 7: Rollover drop bonus reset (prevUsed=8 >= 5 -> newUsed=0.5 < 1) after cooldown
      const tRollover = weeklyReset1 + 2 * HOUR_MS;
      res = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: auth,
        nowMs: tRollover,
        body: makeIngestBody({
          hourly: [],
          quota_snapshot: {
            observed_at_ms: tRollover,
            is_stale: false,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 99.5,
                reset_5h_ms: tRollover + 5 * HOUR_MS,
                remaining_weekly_pct: 99.5,
                reset_weekly_ms: weeklyReset2,
                recent_points: [],
              },
            ],
          },
        }),
      });
      assert.equal(res.json.cycles_opened.length, 1);
      assert.equal(res.json.cycles_opened[0].open_reason, 'bonus_early_reset');
      assert.equal(res.json.cycles_opened[0].cycle_start_ms, tRollover);
    } finally {
      env.DB.close();
    }
  });

  it('supports manual cycle reset, validation, undo, and prevents undoing activation cycle #1 (admin-only)', async () => {
    const env = createTestEnv();
    try {
      const viewerAuth = { Authorization: `Bearer ${env.FAMILY_VIEWER_TOKEN}` };
      const adminAuth = { Authorization: `Bearer ${env.FAMILY_ADMIN_TOKEN}` };
      const nowMs = T0_MS + 10 * HOUR_MS;

      // Viewer role is strictly forbidden (403) from manual cycle reset & undo
      const viewerReset = await callApi(env, '/api/v1/cycles/reset', {
        method: 'POST',
        headers: viewerAuth,
        nowMs,
        body: { scope: 'all_pools' },
      });
      assert.equal(viewerReset.res.status, 403);
      assert.equal(viewerReset.json.error.code, 'FORBIDDEN');
      assert.equal(viewerReset.json.error.message, '需要家庭管理员权限');

      const viewerUndo = await callApi(env, '/api/v1/cycles/undo', {
        method: 'POST',
        headers: viewerAuth,
        nowMs,
        body: { pool_key: 'gemini', pool_mode: 'shared' },
      });
      assert.equal(viewerUndo.res.status, 403);
      assert.equal(viewerUndo.json.error.code, 'FORBIDDEN');

      // Cannot undo initial activation cycle #1 -> 409 CONFLICT
      const undoInit = await callApi(env, '/api/v1/cycles/undo', {
        method: 'POST',
        headers: adminAuth,
        nowMs,
        body: { pool_key: 'gemini', pool_mode: 'shared' },
      });
      assert.equal(undoInit.res.status, 409);
      assert.equal(undoInit.json.error.code, 'CONFLICT');

      // Reject reset_at_ms <= active cycle start
      const badReset = await callApi(env, '/api/v1/cycles/reset', {
        method: 'POST',
        headers: adminAuth,
        nowMs,
        body: { scope: 'pool', pool_key: 'gemini', reset_at_ms: T0_MS },
      });
      assert.equal(badReset.res.status, 400);

      // Manual reset all_pools (admin)
      const manualAll = await callApi(env, '/api/v1/cycles/reset', {
        method: 'POST',
        headers: adminAuth,
        nowMs,
        body: {
          scope: 'all_pools',
          pool_key: null,
          pool_mode: 'shared',
          reset_at_ms: nowMs,
          note: '谷歌发福利提前重置周额度',
        },
      });
      assert.equal(manualAll.res.status, 200);
      assert.equal(manualAll.json.cycles_opened.length, 2);
      assert.equal(manualAll.json.cycles_opened[0].cycle_number, 2);
      assert.equal(manualAll.json.cycles_opened[0].open_reason, 'manual_reset');
      assert.equal(manualAll.json.cycles_opened[0].note, '谷歌发福利提前重置周额度');

      const openedClaudeId = manualAll.json.cycles_opened.find((c) => c.pool_key === 'claude_gpt').cycle_id;

      // Undo claude_gpt cycle #2 -> restores cycle #1
      const undoClaude = await callApi(env, '/api/v1/cycles/undo', {
        method: 'POST',
        headers: adminAuth,
        nowMs: nowMs + 1000,
        body: { pool_key: 'claude_gpt', pool_mode: 'shared' },
      });
      assert.equal(undoClaude.res.status, 200);
      assert.equal(undoClaude.json.reverted_cycle_id, openedClaudeId);
      assert.equal(undoClaude.json.pool_key, 'claude_gpt');

      const activeClaude = await env.DB.prepare(
        `SELECT cycle_id, cycle_number, cycle_end_ms FROM quota_cycles
         WHERE scope_type = 'shared' AND pool_key = 'claude_gpt' AND cycle_end_ms IS NULL`,
      ).first();
      assert.equal(activeClaude.cycle_id, undoClaude.json.restored_cycle_id);
      assert.equal(activeClaude.cycle_number, 1);
    } finally {
      env.DB.close();
    }
  });
});

describe('Dashboard Summary Across All Query Modes', () => {
  it('computes exact KPIs, per-pool cycle windows, historical cycle_id, 5h/today/7d/30d, and per_member mode', async () => {
    const env = createTestEnv();
    try {
      await seedMember(env, { memberId: 'hajimi', displayName: '哈基米', color: '#3b82f6', token: 'tok_h' });
      await seedMember(env, { memberId: 'bob', displayName: 'Bob', color: '#10b981', token: 'tok_b' });

      // Day 1 (2026-12-10 10:00 UTC+8): hajimi uses both pools
      const day1H10 = T0_MS + 10 * HOUR_MS;
      await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: { Authorization: 'Bearer tok_h' },
        nowMs: day1H10 + 1000,
        body: makeIngestBody({
          device: { device_id: 'win-hajimi', device_label: 'Office-Win', os: 'win32' },
          hourly: [
            {
              bucket_hour: '2026-12-10 10:00',
              bucket_start_ms: day1H10,
              report_date: '2026-12-10',
              totals: {
                calls: 10,
                sessions: 2,
                input_tokens: 10000,
                cache_read_tokens: 90000,
                output_tokens: 5000,
                thinking_tokens: 2000,
                total_tokens: 105000,
                cost_usd: 1.5,
                saved_cost_usd: 2.0,
                unpriced_calls: 0,
              },
              models: [
                {
                  model_id: 'claude-sonnet-4-6',
                  model_short: 'sonnet',
                  pool_key: 'claude_gpt',
                  calls: 6,
                  input_tokens: 6000,
                  cache_read_tokens: 60000,
                  output_tokens: 3000,
                  thinking_tokens: 1500,
                  total_tokens: 69000,
                  cost_usd: 1.2,
                  saved_cost_usd: 1.6,
                  unpriced_calls: 0,
                },
                {
                  model_id: 'gemini-4-argon-high',
                  model_short: 'argon-4-high',
                  pool_key: 'gemini',
                  calls: 4,
                  input_tokens: 4000,
                  cache_read_tokens: 30000,
                  output_tokens: 2000,
                  thinking_tokens: 500,
                  total_tokens: 36000,
                  cost_usd: 0.3,
                  saved_cost_usd: 0.4,
                  unpriced_calls: 0,
                },
              ],
            },
          ],
          quota_snapshot: {
            observed_at_ms: day1H10 + 500,
            is_stale: false,
            tier: { tier_id: 'ultra_20x', tier_name: 'Ultra 20x', tier_multiplier: 20, plan_name: 'Google AI Ultra' },
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 82,
                reset_5h_ms: day1H10 + 4 * HOUR_MS,
                remaining_weekly_pct: 91.5,
                reset_weekly_ms: T0_MS + 7 * DAY_MS,
              },
              {
                pool_key: 'claude_gpt',
                remaining_5h_pct: 64,
                reset_5h_ms: day1H10 + 3 * HOUR_MS,
                remaining_weekly_pct: 78,
                reset_weekly_ms: T0_MS + 7 * DAY_MS,
              },
            ],
          },
        }),
      });

      // Manual reset ONLY claude_gpt at Day 2 00:00 UTC+8 (2026-12-11 00:00)
      const day2Start = T0_MS + DAY_MS;
      const viewerAuth = { Authorization: `Bearer ${env.FAMILY_VIEWER_TOKEN}` };
      const adminAuth = { Authorization: `Bearer ${env.FAMILY_ADMIN_TOKEN}` };
      const resetRes = await callApi(env, '/api/v1/cycles/reset', {
        method: 'POST',
        headers: adminAuth,
        nowMs: day2Start + 1000,
        body: { scope: 'pool', pool_key: 'claude_gpt', reset_at_ms: day2Start, note: 'Claude bonus reset' },
      });
      assert.equal(resetRes.res.status, 200);

      // Day 2 (2026-12-11 12:00 UTC+8): Bob uses claude_gpt
      const day2H12 = day2Start + 12 * HOUR_MS;
      await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: { Authorization: 'Bearer tok_b' },
        nowMs: day2H12 + 1000,
        body: makeIngestBody({
          device: { device_id: 'mac-bob', device_label: 'Bob-Mac', os: 'darwin' },
          hourly: [
            {
              bucket_hour: '2026-12-11 12:00',
              bucket_start_ms: day2H12,
              report_date: '2026-12-11',
              totals: {
                calls: 8,
                sessions: 1,
                input_tokens: 4000,
                cache_read_tokens: 36000,
                output_tokens: 2000,
                thinking_tokens: 500,
                total_tokens: 42000,
                cost_usd: 0.8,
                saved_cost_usd: 1.0,
                unpriced_calls: 0,
              },
              models: [
                {
                  model_id: 'claude-sonnet-4-6',
                  model_short: 'sonnet',
                  pool_key: 'claude_gpt',
                  calls: 8,
                  input_tokens: 4000,
                  cache_read_tokens: 36000,
                  output_tokens: 2000,
                  thinking_tokens: 500,
                  total_tokens: 42000,
                  cost_usd: 0.8,
                  saved_cost_usd: 1.0,
                  unpriced_calls: 0,
                },
              ],
            },
          ],
          quota_snapshot: {
            observed_at_ms: day2H12 + 500,
            is_stale: false,
            tier: { tier_id: 'ultra_20x', tier_name: 'Ultra 20x', tier_multiplier: 20, plan_name: 'Google AI Ultra' },
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 90,
                reset_5h_ms: day2H12 + 3 * HOUR_MS,
                remaining_weekly_pct: 91.5,
                reset_weekly_ms: T0_MS + 7 * DAY_MS,
              },
              {
                pool_key: 'claude_gpt',
                remaining_5h_pct: 75,
                reset_5h_ms: day2H12 + 2 * HOUR_MS,
                remaining_weekly_pct: 96,
                reset_weekly_ms: T0_MS + 7 * DAY_MS,
              },
            ],
          },
        }),
      });

      const nowMs = day2H12 + 2000;

      // 1. range=cycle&pool=all:
      //    - gemini active cycle started at T0 -> includes Day 1 hajimi gemini (4 calls, $0.30)
      //    - claude_gpt active cycle started at Day 2 -> includes ONLY Day 2 Bob claude (8 calls, $0.80), excludes Day 1 hajimi claude!
      const cycleAll = await callApi(env, '/api/v1/dashboard/summary?range=cycle&pool=all', {
        headers: viewerAuth,
        nowMs,
      });
      assert.equal(cycleAll.res.status, 200);
      assert.equal(cycleAll.json.kpis.calls, 12);
      assert.equal(cycleAll.json.kpis.cost_usd, 1.1);
      assert.equal(cycleAll.json.kpis.active_members, 2);
      assert.equal(cycleAll.json.kpis.total_members, 2);
      assert.equal(cycleAll.json.kpis.lowest_pool.pool_key, 'claude_gpt');
      assert.equal(cycleAll.json.kpis.lowest_pool.window_type, '5h');
      assert.equal(cycleAll.json.kpis.lowest_pool.remaining_pct, 75);
      // Shared pool metadata resolves display_name and device_label
      const gemCard = cycleAll.json.shared_pools.find((p) => p.pool_key === 'gemini');
      assert.equal(gemCard.reported_by_member, 'bob');
      assert.equal(gemCard.reported_by_display_name, 'Bob');
      assert.equal(gemCard.reported_by_device, 'Bob-Mac');
      assert.equal(gemCard.cycle_usage.calls, 4);
      assert.equal(gemCard.cycle_usage.uncached_tokens, 4000);
      const claudeCard = cycleAll.json.shared_pools.find((p) => p.pool_key === 'claude_gpt');
      assert.equal(claudeCard.cycle_usage.calls, 8);
      assert.equal(claudeCard.cycle_usage.cost_usd, 0.8);
      // Verify uncached_share_pct math: total uncached = (4000+2000) + (4000+2000) = 12000 -> 50% each
      const bobRow = cycleAll.json.members.find((m) => m.member_id === 'bob');
      assert.equal(bobRow.uncached_share_pct, 50);
      assert.equal(bobRow.cache_hit_pct, 90);
      // Top member for claude-sonnet-4-6 in current cycle is Bob
      const sonnetRow = cycleAll.json.models.find((m) => m.model_id === 'claude-sonnet-4-6');
      assert.equal(sonnetRow.top_member_id, 'bob');
      assert.equal(sonnetRow.top_member_name, 'Bob');

      // 2. Historical cycle_id (Cycle #1 of claude_gpt, closed at day2Start): includes ONLY Day 1 hajimi claude!
      const oldClaudeCycle = await env.DB.prepare(
        `SELECT cycle_id FROM quota_cycles WHERE pool_key = 'claude_gpt' AND cycle_number = 1`,
      ).first();
      const histCycle = await callApi(
        env,
        `/api/v1/dashboard/summary?cycle_id=${oldClaudeCycle.cycle_id}`,
        { headers: viewerAuth, nowMs },
      );
      assert.equal(histCycle.res.status, 200);
      assert.equal(histCycle.json.meta.selected_cycle_id, oldClaudeCycle.cycle_id);
      assert.equal(histCycle.json.meta.pool, 'claude_gpt');
      assert.equal(histCycle.json.kpis.calls, 6);
      assert.equal(histCycle.json.kpis.cost_usd, 1.2);
      assert.equal(histCycle.json.models[0].top_member_id, 'hajimi');

      // 3. range=today -> granularity === 'hour', includes ONLY Day 2 (Bob, 8 calls)
      const todayRes = await callApi(env, '/api/v1/dashboard/summary?range=today', {
        headers: viewerAuth,
        nowMs,
      });
      assert.equal(todayRes.res.status, 200);
      assert.equal(todayRes.json.trend.granularity, 'hour');
      assert.equal(todayRes.json.kpis.calls, 8);

      // 4. range=5h -> granularity === 'hour', includes Day 2 12:00 (within 5h of reset_5h_ms = 14:00 -> 09:00..now)
      const fiveH = await callApi(env, '/api/v1/dashboard/summary?range=5h', {
        headers: viewerAuth,
        nowMs,
      });
      assert.equal(fiveH.res.status, 200);
      assert.equal(fiveH.json.trend.granularity, 'hour');
      assert.equal(fiveH.json.kpis.calls, 8);

      // 5. range=7d & range=30d -> granularity === 'day', includes BOTH Day 1 and Day 2 (10 + 8 = 18 calls)
      const sevenD = await callApi(env, '/api/v1/dashboard/summary?range=7d', {
        headers: viewerAuth,
        nowMs,
      });
      assert.equal(sevenD.res.status, 200);
      assert.equal(sevenD.json.trend.granularity, 'day');
      assert.equal(sevenD.json.kpis.calls, 18);
      assert.equal(sevenD.json.kpis.cost_usd, 2.3);

      const thirtyD = await callApi(env, '/api/v1/dashboard/summary?range=30d&pool=gemini', {
        headers: viewerAuth,
        nowMs,
      });
      assert.equal(thirtyD.res.status, 200);
      assert.equal(thirtyD.json.trend.granularity, 'day');
      assert.equal(thirtyD.json.kpis.calls, 4);
      assert.equal(thirtyD.json.kpis.cost_usd, 0.3);

      // 6. pool_mode=per_member with a member-specific reset for Bob at day2H12 + 1h (excludes Bob's earlier hour)
      await callApi(env, '/api/v1/cycles/reset', {
        method: 'POST',
        headers: adminAuth,
        nowMs: day2H12 + HOUR_MS + 1000,
        body: {
          scope: 'pool',
          pool_key: 'claude_gpt',
          pool_mode: 'per_member',
          member_id: 'bob',
          reset_at_ms: day2H12 + HOUR_MS,
          note: 'Bob personal reset',
        },
      });
      const perMemberRes = await callApi(
        env,
        '/api/v1/dashboard/summary?range=cycle&pool=claude_gpt&pool_mode=per_member',
        { headers: viewerAuth, nowMs: day2H12 + HOUR_MS + 2000 },
      );
      assert.equal(perMemberRes.res.status, 200);
      assert.equal(perMemberRes.json.meta.pool_mode, 'per_member');
      const bobPM = perMemberRes.json.members.find((m) => m.member_id === 'bob');
      assert.equal(bobPM.calls, 0); // Bob's earlier 12:00 hour is before his 13:00 per-member reset
    } finally {
      env.DB.close();
    }
  });
});

describe('manage-members CLI Helpers', () => {
  it('generates valid tokens, matching SHA-256 hashes, SQL, and production config.json', async () => {
    const token = generateToken('agy_mem');
    assert.ok(token.startsWith('agy_mem_'));
    assert.ok(token.length >= 36);

    const cliHash = cliSha256Hex(token);
    const workerHash = await sha256Hex(token);
    assert.equal(cliHash, workerHash);
    assert.match(cliHash, /^[0-9a-f]{64}$/);

    const sql = buildCreateMemberSql({
      memberId: 'hajimi',
      displayName: "Ha'jimi",
      avatarColor: '#3b82f6',
      tokenHash: cliHash,
      nowMs: T0_MS,
    });
    assert.ok(sql.includes("'Ha''jimi'"));
    assert.ok(sql.includes(cliHash));

    const cfg = buildMemberConfig({
      memberId: 'hajimi',
      displayName: '哈基米',
      token,
      emails: ['family1@gmail.com'],
    });
    assert.equal(cfg.endpoint, 'https://quota.example.com');
    assert.equal(cfg.token, token);
    assert.equal(cfg.timezone, 'Asia/Shanghai');
    assert.deepEqual(cfg.allowedAccounts, ['family1@gmail.com']);

    const cfgNoEmail = buildMemberConfig({
      memberId: 'hajimi',
      displayName: '哈基米',
      token,
    });
    assert.deepEqual(cfgNoEmail.allowedAccounts, ['REPLACE_WITH_FAMILY_EMAIL']);

    const sqlWithShares = buildCreateMemberSql({
      memberId: 'owner',
      displayName: 'Owner',
      avatarColor: '#10b981',
      quotaShares: 10,
      tokenHash: cliHash,
      nowMs: T0_MS,
    });
    assert.ok(sqlWithShares.includes('quota_shares'));
    assert.ok(sqlWithShares.includes(', 10,'));

    const admToken = generateToken('agy_adm');
    assert.ok(admToken.startsWith('agy_adm_'));
  });
});

describe('v1.1 Dual-Role Authentication & Legacy v1 Cookie Compatibility', () => {
  it('distinguishes admin vs viewer logins, v2 cookies, legacy v1 cookies, and admin_configured=false', async () => {
    const env = createTestEnv();
    try {
      const nowMs = T0_MS + 12 * HOUR_MS;

      // 1. Admin login issues v2 cookie with role='admin'
      const adminLogin = await callApi(env, '/api/v1/auth/login', {
        method: 'POST',
        body: { token: env.FAMILY_ADMIN_TOKEN },
        nowMs,
      });
      assert.equal(adminLogin.res.status, 200);
      assert.equal(adminLogin.json.ok, true);
      assert.equal(adminLogin.json.role, 'admin');
      assert.equal(adminLogin.json.expires_at_ms, Math.floor(nowMs / 1000) * 1000 + 2592000 * 1000);
      const adminCookie = adminLogin.res.headers.get('Set-Cookie').split(';')[0];

      // /auth/me with admin cookie
      const meAdmin = await callApi(env, '/api/v1/auth/me', {
        headers: { Cookie: adminCookie },
        nowMs,
      });
      assert.equal(meAdmin.res.status, 200);
      assert.equal(meAdmin.json.authenticated, true);
      assert.equal(meAdmin.json.role, 'admin');
      assert.equal(meAdmin.json.auth_mode, 'cookie');
      assert.equal(meAdmin.json.admin_configured, true);

      // Dashboard summary exposes meta.role='admin' and meta.admin_configured=true
      const dashAdmin = await callApi(env, '/api/v1/dashboard/summary', {
        headers: { Cookie: adminCookie },
        nowMs,
      });
      assert.equal(dashAdmin.res.status, 200);
      assert.equal(dashAdmin.json.meta.role, 'admin');
      assert.equal(dashAdmin.json.meta.admin_configured, true);

      // 2. Viewer login issues v2 cookie with role='viewer'
      const viewerLogin = await callApi(env, '/api/v1/auth/login', {
        method: 'POST',
        body: { token: env.FAMILY_VIEWER_TOKEN },
        nowMs,
      });
      assert.equal(viewerLogin.res.status, 200);
      assert.equal(viewerLogin.json.role, 'viewer');
      const viewerCookie = viewerLogin.res.headers.get('Set-Cookie').split(';')[0];

      const meViewer = await callApi(env, '/api/v1/auth/me', {
        headers: { Cookie: viewerCookie },
        nowMs,
      });
      assert.equal(meViewer.json.authenticated, true);
      assert.equal(meViewer.json.role, 'viewer');
      assert.equal(meViewer.json.auth_mode, 'cookie');
      assert.equal(meViewer.json.admin_configured, true);

      // Bearer auth role detection
      const meAdminBearer = await callApi(env, '/api/v1/auth/me', {
        headers: { Authorization: `Bearer ${env.FAMILY_ADMIN_TOKEN}` },
        nowMs,
      });
      assert.equal(meAdminBearer.json.role, 'admin');
      assert.equal(meAdminBearer.json.auth_mode, 'bearer');

      // 3. Legacy v1 cookie is accepted as role='viewer' and blocked from admin endpoints
      const expSec = Math.floor(nowMs / 1000) + 3600;
      const legacyVal = await signLegacyV1SessionValue(env, expSec);
      const legacyCookie = `agy_family_session=${legacyVal}`;
      const meLegacy = await callApi(env, '/api/v1/auth/me', {
        headers: { Cookie: legacyCookie },
        nowMs,
      });
      assert.equal(meLegacy.json.authenticated, true);
      assert.equal(meLegacy.json.role, 'viewer');
      assert.equal(meLegacy.json.auth_mode, 'cookie');

      const adminWithLegacy = await callApi(env, '/api/v1/admin/overview', {
        headers: { Cookie: legacyCookie },
        nowMs,
      });
      assert.equal(adminWithLegacy.res.status, 403);
      assert.equal(adminWithLegacy.json.error.code, 'FORBIDDEN');
      assert.equal(adminWithLegacy.json.error.message, '需要家庭管理员权限');

      // 4. Unauthenticated request to admin endpoint returns 401
      const adminUnauth = await callApi(env, '/api/v1/admin/overview', { nowMs });
      assert.equal(adminUnauth.res.status, 401);
      assert.equal(adminUnauth.json.error.code, 'UNAUTHORIZED');
    } finally {
      env.DB.close();
    }
  });

  it('works cleanly when FAMILY_ADMIN_TOKEN is unset (admin_configured=false)', async () => {
    const env = createTestEnv({ FAMILY_ADMIN_TOKEN: undefined });
    try {
      const nowMs = T0_MS + 12 * HOUR_MS;
      const login = await callApi(env, '/api/v1/auth/login', {
        method: 'POST',
        body: { token: env.FAMILY_VIEWER_TOKEN },
        nowMs,
      });
      assert.equal(login.res.status, 200);
      assert.equal(login.json.role, 'viewer');

      const me = await callApi(env, '/api/v1/auth/me', {
        headers: { Authorization: `Bearer ${env.FAMILY_VIEWER_TOKEN}` },
        nowMs,
      });
      assert.equal(me.json.authenticated, true);
      assert.equal(me.json.role, 'viewer');
      assert.equal(me.json.admin_configured, false);

      const dash = await callApi(env, '/api/v1/dashboard/summary', {
        headers: { Authorization: `Bearer ${env.FAMILY_VIEWER_TOKEN}` },
        nowMs,
      });
      assert.equal(dash.res.status, 200);
      assert.equal(dash.json.meta.role, 'viewer');
      assert.equal(dash.json.meta.admin_configured, false);

      const blocked = await callApi(env, '/api/v1/admin/overview', {
        headers: { Authorization: `Bearer ${env.FAMILY_VIEWER_TOKEN}` },
        nowMs,
      });
      assert.equal(blocked.res.status, 403);
    } finally {
      env.DB.close();
    }
  });
});

describe('v1.1 Ingest Auto-Calibration (rate_estimate) & Capacity Precedence', () => {
  it('updates auto capacities monotonically from fresh calibrated rate_estimate and ignores invalid/stale inputs', async () => {
    const env = createTestEnv();
    try {
      await seedMember(env, { memberId: 'hajimi', displayName: '哈基米', token: 'tok_h', quotaShares: 10 });
      const memAuth = { Authorization: 'Bearer tok_h' };
      const adminAuth = { Authorization: `Bearer ${env.FAMILY_ADMIN_TOKEN}` };
      const t1 = T0_MS + 2 * HOUR_MS;

      // 1. Invalid/out-of-range rate_estimate fields MUST NOT fail ingest
      let res = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: memAuth,
        nowMs: t1,
        body: makeIngestBody({
          hourly: [],
          quota_snapshot: {
            observed_at_ms: t1,
            is_stale: false,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 90,
                reset_5h_ms: t1 + 4 * HOUR_MS,
                remaining_weekly_pct: 95,
                reset_weekly_ms: T0_MS + 7 * DAY_MS,
                rate_estimate: {
                  eq_full_5h_usd: -10,
                  eq_full_weekly_usd: 99999999,
                  samples_5h: 50,
                  samples_weekly: 50,
                  source_5h: 'calibrated',
                  source_weekly: 'calibrated',
                },
              },
              {
                pool_key: 'claude_gpt',
                remaining_5h_pct: 80,
                reset_5h_ms: t1 + 3 * HOUR_MS,
                remaining_weekly_pct: 85,
                reset_weekly_ms: T0_MS + 7 * DAY_MS,
                rate_estimate: {
                  eq_full_5h_usd: 30,
                  eq_full_weekly_usd: 60,
                  samples_5h: 2, // < 5 and not 'calibrated' -> ignored
                  samples_weekly: 2,
                  source_5h: 'default',
                  source_weekly: 'default',
                },
              },
            ],
          },
        }),
      });
      assert.equal(res.res.status, 200);

      // Verify still at default_baseline
      let overview = await callApi(env, '/api/v1/admin/overview', { headers: adminAuth, nowMs: t1 });
      const gemInit = overview.json.pool_capacities.find((p) => p.pool_key === 'gemini');
      const claInit = overview.json.pool_capacities.find((p) => p.pool_key === 'claude_gpt');
      assert.equal(gemInit.source_weekly, 'default_baseline');
      assert.equal(gemInit.effective_eq_full_weekly_usd, 2400);
      assert.equal(claInit.source_weekly, 'default_baseline');
      assert.equal(claInit.effective_eq_full_weekly_usd, 49.1);

      // 2. Fresh calibrated rate_estimate updates auto_eq_full_*
      const t2 = t1 + HOUR_MS;
      res = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: memAuth,
        nowMs: t2,
        body: makeIngestBody({
          hourly: [],
          quota_snapshot: {
            observed_at_ms: t2,
            is_stale: false,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 88,
                reset_5h_ms: t2 + 3 * HOUR_MS,
                remaining_weekly_pct: 94,
                reset_weekly_ms: T0_MS + 7 * DAY_MS,
                rate_estimate: {
                  eq_full_5h_usd: 620,
                  eq_full_weekly_usd: 2550,
                  rate_5h_pct_per_usd: 0.1613,
                  rate_weekly_pct_per_usd: 0.0392,
                  samples_5h: 46,
                  samples_weekly: 36,
                  source_5h: 'calibrated',
                  source_weekly: 'calibrated',
                },
              },
              {
                pool_key: 'claude_gpt',
                remaining_5h_pct: 75,
                reset_5h_ms: t2 + 2 * HOUR_MS,
                remaining_weekly_pct: 82,
                reset_weekly_ms: T0_MS + 7 * DAY_MS,
                rate_estimate: {
                  eq_full_5h_usd: 26.5,
                  eq_full_weekly_usd: null, // only 5h calibrated
                  samples_5h: 12,
                  samples_weekly: 1,
                  source_5h: 'calibrated',
                  source_weekly: 'default',
                },
              },
            ],
          },
        }),
      });
      assert.equal(res.res.status, 200);

      // 3. Stale snapshot or older observed_at_ms MUST NOT overwrite calibrated values
      await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: memAuth,
        nowMs: t2 + 60000,
        body: makeIngestBody({
          hourly: [],
          quota_snapshot: {
            observed_at_ms: t2 + 60000,
            is_stale: true,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 50,
                remaining_weekly_pct: 50,
                rate_estimate: {
                  eq_full_5h_usd: 100,
                  eq_full_weekly_usd: 200,
                  samples_5h: 99,
                  samples_weekly: 99,
                  source_5h: 'calibrated',
                  source_weekly: 'calibrated',
                },
              },
            ],
          },
        }),
      });

      await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: memAuth,
        nowMs: t2 + 120000,
        body: makeIngestBody({
          hourly: [],
          quota_snapshot: {
            observed_at_ms: t2 - 5000, // older!
            is_stale: false,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 88,
                remaining_weekly_pct: 94,
                rate_estimate: {
                  eq_full_5h_usd: 111,
                  eq_full_weekly_usd: 222,
                  samples_5h: 99,
                  samples_weekly: 99,
                  source_5h: 'calibrated',
                  source_weekly: 'calibrated',
                },
              },
            ],
          },
        }),
      });

      overview = await callApi(env, '/api/v1/admin/overview', { headers: adminAuth, nowMs: t2 + 120000 });
      const gemCal = overview.json.pool_capacities.find((p) => p.pool_key === 'gemini');
      const claCal = overview.json.pool_capacities.find((p) => p.pool_key === 'claude_gpt');
      assert.equal(gemCal.effective_eq_full_5h_usd, 620);
      assert.equal(gemCal.effective_eq_full_weekly_usd, 2550);
      assert.equal(gemCal.source_5h, 'calibrated');
      assert.equal(gemCal.source_weekly, 'calibrated');
      assert.equal(gemCal.auto_samples_weekly, 36);
      assert.equal(gemCal.auto_reported_by, 'hajimi');

      assert.equal(claCal.effective_eq_full_5h_usd, 26.5);
      assert.equal(claCal.source_5h, 'calibrated');
      assert.equal(claCal.effective_eq_full_weekly_usd, 49.1);
      assert.equal(claCal.source_weekly, 'default_baseline');
    } finally {
      env.DB.close();
    }
  });
});

describe('v1.1 Quota Allocation Engine (5x / 5x / 10x Per-Pool Math)', () => {
  it('computes exact allowance, over/warning/ok statuses, unattributed gap, per-pool cycle slicing, and 5h window', async () => {
    const env = createTestEnv();
    try {
      // 3 active members: Alice 5x (25%), Bob 5x (25%), Owner 10x (50%) -> total 20x
      // Plus 1 inactive member with historical usage (should NOT dilute active 25/25/50 shares!)
      await seedMember(env, { memberId: 'alice', displayName: 'Alice', color: '#f59e0b', token: 'tok_a', quotaShares: 5 });
      await seedMember(env, { memberId: 'bob', displayName: 'Bob', color: '#10b981', token: 'tok_b', quotaShares: 5 });
      await seedMember(env, { memberId: 'owner', displayName: 'Owner', color: '#3b82f6', token: 'tok_o', quotaShares: 10 });
      await seedMember(env, { memberId: 'former', displayName: 'Former', color: '#94a3b8', token: 'tok_f', quotaShares: 5, active: 1 });

      const h1 = T0_MS + 10 * HOUR_MS;
      // Former member has Day 1 gemini cost $24 (1% of $2400), then gets deactivated
      await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: { Authorization: 'Bearer tok_f' },
        nowMs: h1,
        body: makeIngestBody({
          device: { device_id: 'old-pc', device_label: 'Old-PC', os: 'linux' },
          hourly: [
            {
              bucket_hour: '2026-12-10 10:00',
              bucket_start_ms: h1,
              report_date: '2026-12-10',
              totals: {
                calls: 2, sessions: 1, input_tokens: 1000, cache_read_tokens: 0,
                output_tokens: 500, thinking_tokens: 0, total_tokens: 1500,
                cost_usd: 24, saved_cost_usd: 0, unpriced_calls: 0,
              },
              models: [
                {
                  model_id: 'gemini-4-argon-high', model_short: 'argon-4-high', pool_key: 'gemini',
                  calls: 2, input_tokens: 1000, cache_read_tokens: 0,
                  output_tokens: 500, thinking_tokens: 0, total_tokens: 1500,
                  cost_usd: 24, saved_cost_usd: 0, unpriced_calls: 0,
                },
              ],
            },
          ],
        }),
      });
      await env.DB.prepare('UPDATE members SET active = 0 WHERE member_id = ?').bind('former').run();

      // Day 1: Alice spends $20 on claude_gpt (will be excluded after claude_gpt cycle reset on Day 2!)
      // and $240 on gemini (10% of $2400, 40% of her 25% allowance -> ok)
      await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: { Authorization: 'Bearer tok_a' },
        nowMs: h1 + 1000,
        body: makeIngestBody({
          device: { device_id: 'alice-pc', device_label: 'Alice-PC', os: 'win32' },
          hourly: [
            {
              bucket_hour: '2026-12-10 10:00',
              bucket_start_ms: h1,
              report_date: '2026-12-10',
              totals: {
                calls: 20, sessions: 2, input_tokens: 10000, cache_read_tokens: 0,
                output_tokens: 5000, thinking_tokens: 0, total_tokens: 15000,
                cost_usd: 260, saved_cost_usd: 0, unpriced_calls: 0,
              },
              models: [
                {
                  model_id: 'claude-sonnet-4-6', model_short: 'sonnet', pool_key: 'claude_gpt',
                  calls: 10, input_tokens: 5000, cache_read_tokens: 0,
                  output_tokens: 2500, thinking_tokens: 0, total_tokens: 7500,
                  cost_usd: 20, saved_cost_usd: 0, unpriced_calls: 0,
                },
                {
                  model_id: 'gemini-4-argon-high', model_short: 'argon-4-high', pool_key: 'gemini',
                  calls: 10, input_tokens: 5000, cache_read_tokens: 0,
                  output_tokens: 2500, thinking_tokens: 0, total_tokens: 7500,
                  cost_usd: 240, saved_cost_usd: 0, unpriced_calls: 0,
                },
              ],
            },
          ],
        }),
      });

      // Reset ONLY claude_gpt cycle at Day 2 00:00
      const day2Start = T0_MS + DAY_MS;
      const adminAuth = { Authorization: `Bearer ${env.FAMILY_ADMIN_TOKEN}` };
      await callApi(env, '/api/v1/cycles/reset', {
        method: 'POST',
        headers: adminAuth,
        nowMs: day2Start + 1000,
        body: { scope: 'pool', pool_key: 'claude_gpt', reset_at_ms: day2Start, note: 'Claude reset' },
      });

      // Day 2 12:00:
      // claude_gpt weekly eq_full = $49.1:
      //   Alice (25% = $12.275) spends $14.73 -> used_pool_pct = 30%, used_of_allowance_pct = 120% -> 'over', over_quota = 5%
      //   Bob   (25% = $12.275) spends $9.82  -> used_pool_pct = 20%, used_of_allowance_pct = 80%  -> 'warning', remaining_pool_pct = 5%
      //   Owner (50% = $24.55)  has NOT synced any device -> has_synced = false, used = 0, status = 'ok'
      const day2H12 = day2Start + 12 * HOUR_MS;
      await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: { Authorization: 'Bearer tok_a' },
        nowMs: day2H12 + 1000,
        body: makeIngestBody({
          device: { device_id: 'alice-pc', device_label: 'Alice-PC', os: 'win32' },
          hourly: [
            {
              bucket_hour: '2026-12-11 12:00',
              bucket_start_ms: day2H12,
              report_date: '2026-12-11',
              totals: {
                calls: 15, sessions: 1, input_tokens: 1000, cache_read_tokens: 0,
                output_tokens: 500, thinking_tokens: 0, total_tokens: 1500,
                cost_usd: 14.73, saved_cost_usd: 0, unpriced_calls: 0,
              },
              models: [
                {
                  model_id: 'claude-sonnet-4-6', model_short: 'sonnet', pool_key: 'claude_gpt',
                  calls: 15, input_tokens: 1000, cache_read_tokens: 0,
                  output_tokens: 500, thinking_tokens: 0, total_tokens: 1500,
                  cost_usd: 14.73, saved_cost_usd: 0, unpriced_calls: 0,
                },
              ],
            },
          ],
          quota_snapshot: {
            observed_at_ms: day2H12 + 500,
            is_stale: false,
            pools: [
              {
                pool_key: 'gemini',
                remaining_5h_pct: 90,
                reset_5h_ms: day2H12 + 3 * HOUR_MS,
                remaining_weekly_pct: 80, // official_used_pct = 20%
                reset_weekly_ms: T0_MS + 7 * DAY_MS,
              },
              {
                pool_key: 'claude_gpt',
                remaining_5h_pct: 20, // official_used_pct (5h) = 80%
                reset_5h_ms: day2H12 + 3 * HOUR_MS,
                remaining_weekly_pct: 40, // official_used_pct (weekly) = 60%
                reset_weekly_ms: T0_MS + 7 * DAY_MS,
              },
            ],
          },
        }),
      });

      await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: { Authorization: 'Bearer tok_b' },
        nowMs: day2H12 + 2000,
        body: makeIngestBody({
          device: { device_id: 'bob-mac', device_label: 'Bob-Mac', os: 'darwin' },
          hourly: [
            {
              bucket_hour: '2026-12-11 12:00',
              bucket_start_ms: day2H12,
              report_date: '2026-12-11',
              totals: {
                calls: 10, sessions: 1, input_tokens: 1000, cache_read_tokens: 0,
                output_tokens: 500, thinking_tokens: 0, total_tokens: 1500,
                cost_usd: 9.82, saved_cost_usd: 0, unpriced_calls: 0,
              },
              models: [
                {
                  model_id: 'claude-sonnet-4-6', model_short: 'sonnet', pool_key: 'claude_gpt',
                  calls: 10, input_tokens: 1000, cache_read_tokens: 0,
                  output_tokens: 500, thinking_tokens: 0, total_tokens: 1500,
                  cost_usd: 9.82, saved_cost_usd: 0, unpriced_calls: 0,
                },
              ],
            },
          ],
        }),
      });

      const nowMs = day2H12 + 3000;
      const viewerAuth = { Authorization: `Bearer ${env.FAMILY_VIEWER_TOKEN}` };

      // 1. range=cycle&pool=all -> window='weekly', BOTH pools present
      const summary = await callApi(env, '/api/v1/dashboard/summary?range=cycle&pool=all', {
        headers: viewerAuth,
        nowMs,
      });
      assert.equal(summary.res.status, 200);

      // members[] has quota_shares & share_pct
      const mAlice = summary.json.members.find((m) => m.member_id === 'alice');
      const mOwner = summary.json.members.find((m) => m.member_id === 'owner');
      const mFormer = summary.json.members.find((m) => m.member_id === 'former');
      assert.equal(mAlice.quota_shares, 5);
      assert.equal(mAlice.share_pct, 25);
      assert.equal(mOwner.quota_shares, 10);
      assert.equal(mOwner.share_pct, 50);
      assert.equal(mFormer.share_pct, 0);

      // quota_allocation checks
      const qa = summary.json.quota_allocation;
      assert.equal(qa.window, 'weekly');
      assert.equal(qa.range, 'cycle');
      assert.equal(qa.total_shares, 20);
      assert.equal(qa.pools.length, 2);

      const claPool = qa.pools.find((p) => p.pool_key === 'claude_gpt');
      assert.equal(claPool.eq_full_usd, 49.1);
      assert.equal(claPool.capacity_source, 'default_baseline');
      assert.equal(claPool.official_used_pct, 60);
      assert.equal(claPool.official_remaining_pct, 40);
      // Day 1 Alice $20 excluded! Only Day 2 Alice ($14.73 = 30%) + Bob ($9.82 = 20%) = 50%
      assert.equal(claPool.total_cost_usd, 24.55);
      assert.equal(claPool.attributed_used_pct, 50);
      assert.equal(claPool.unattributed_used_pct, 10);
      // Sorted by used_pool_pct DESC, quota_shares DESC -> [alice (30%), bob (20%), owner (0%, 10x)]
      assert.deepEqual(
        claPool.members.map((m) => m.member_id),
        ['alice', 'bob', 'owner'],
      );

      const claAlice = claPool.members[0];
      assert.equal(claAlice.allowance_pool_pct, 25);
      assert.equal(claAlice.allowance_usd, 12.275);
      assert.equal(claAlice.used_cost_usd, 14.73);
      assert.equal(claAlice.used_pool_pct, 30);
      assert.equal(claAlice.used_of_allowance_pct, 120);
      assert.equal(claAlice.remaining_pool_pct, 0);
      assert.equal(claAlice.remaining_usd, 0);
      assert.equal(claAlice.over_quota_pool_pct, 5);
      assert.equal(claAlice.status, 'over');
      assert.equal(claAlice.has_synced, true);

      const claBob = claPool.members[1];
      assert.equal(claBob.used_pool_pct, 20);
      assert.equal(claBob.used_of_allowance_pct, 80);
      assert.equal(claBob.remaining_pool_pct, 5);
      assert.equal(claBob.remaining_usd, 2.455);
      assert.equal(claBob.over_quota_pool_pct, 0);
      assert.equal(claBob.status, 'warning');
      assert.equal(claBob.has_synced, true);

      const claOwner = claPool.members[2];
      assert.equal(claOwner.allowance_pool_pct, 50);
      assert.equal(claOwner.allowance_usd, 24.55);
      assert.equal(claOwner.used_cost_usd, 0);
      assert.equal(claOwner.status, 'ok');
      assert.equal(claOwner.has_synced, false);

      // Gemini pool kept Day 1 usage (active cycle still from T0): Alice $240 (10%) + Former $24 (1%) = 11%
      const gemPool = qa.pools.find((p) => p.pool_key === 'gemini');
      assert.equal(gemPool.eq_full_usd, 2400);
      assert.equal(gemPool.total_cost_usd, 264);
      assert.equal(gemPool.attributed_used_pct, 11);
      assert.equal(gemPool.official_used_pct, 20);
      assert.equal(gemPool.unattributed_used_pct, 9);
      const gemFormer = gemPool.members.find((m) => m.member_id === 'former');
      assert.ok(gemFormer);
      assert.equal(gemFormer.active, false);
      assert.equal(gemFormer.allowance_pool_pct, 0);
      assert.equal(gemFormer.used_pool_pct, 1);

      // 2. range=5h switches window to '5h' and uses 5h capacities (600 / 24.6)
      const fiveH = await callApi(env, '/api/v1/dashboard/summary?range=5h&pool=claude_gpt', {
        headers: viewerAuth,
        nowMs,
      });
      assert.equal(fiveH.res.status, 200);
      assert.equal(fiveH.json.quota_allocation.window, '5h');
      assert.equal(fiveH.json.quota_allocation.pools.length, 1);
      const cla5h = fiveH.json.quota_allocation.pools[0];
      assert.equal(cla5h.pool_key, 'claude_gpt');
      assert.equal(cla5h.eq_full_usd, 24.6);
      assert.equal(cla5h.official_used_pct, 80);
      // trend is still preserved for backward compatibility
      assert.ok(Array.isArray(fiveH.json.trend.buckets));
    } finally {
      env.DB.close();
    }
  });
});

describe('v1.1 Admin Management API (/api/v1/admin/*)', () => {
  it('supports full admin CRUD lifecycle, token creation/rotation, shares batch, capacity overrides, and settings', async () => {
    const env = createTestEnv();
    try {
      const adminAuth = { Authorization: `Bearer ${env.FAMILY_ADMIN_TOKEN}` };
      const viewerAuth = { Authorization: `Bearer ${env.FAMILY_VIEWER_TOKEN}` };
      const nowMs = T0_MS + 10 * HOUR_MS;

      // Viewer rejected (403) across ALL /api/v1/admin/* endpoints
      const adminChecks = [
        ['GET', '/api/v1/admin/overview'],
        ['PUT', '/api/v1/admin/members/shares', { items: [] }],
        ['POST', '/api/v1/admin/members', { member_id: 'x1', display_name: 'X' }],
        ['PATCH', '/api/v1/admin/members/x1', { display_name: 'Y' }],
        ['POST', '/api/v1/admin/members/x1/rotate-token', {}],
        ['PUT', '/api/v1/admin/pool-capacities', { pool_key: 'gemini', override_eq_full_5h_usd: 500 }],
        ['PUT', '/api/v1/admin/settings', { pool_mode: 'shared' }],
      ];
      for (const [method, urlPath, body] of adminChecks) {
        const res = await callApi(env, urlPath, { method, headers: viewerAuth, body, nowMs });
        assert.equal(res.res.status, 403, `Expected 403 for viewer on ${method} ${urlPath}`);
        assert.equal(res.json.error.code, 'FORBIDDEN');
      }

      // 1. POST /api/v1/admin/members -> creates member + returns token once + config_json
      const createA = await callApi(env, '/api/v1/admin/members', {
        method: 'POST',
        headers: adminAuth,
        nowMs,
        body: {
          member_id: 'hajimi',
          display_name: '哈基米',
          avatar_color: '#3b82f6',
          quota_shares: 10,
          email: 'hajimi@gmail.com',
        },
      });
      assert.equal(createA.res.status, 201);
      assert.equal(createA.json.ok, true);
      assert.ok(createA.json.token.startsWith('agy_mem_'));
      assert.equal(createA.json.member.member_id, 'hajimi');
      assert.equal(createA.json.member.quota_shares, 10);
      assert.equal(createA.json.member.share_pct, 100);
      assert.equal('ingest_token_hash' in createA.json.member, false);
      assert.equal(createA.json.config_json.token, createA.json.token);
      assert.deepEqual(createA.json.config_json.allowedAccounts, ['hajimi@gmail.com']);
      assert.equal(createA.json.config_json.endpoint, BASE_URL);
      assert.equal(createA.json.config_json.autoUpdate, true);
      assert.equal(createA.json.config_json.autoUpdateRepo, null);

      // Duplicate member_id -> 409 CONFLICT
      const dup = await callApi(env, '/api/v1/admin/members', {
        method: 'POST',
        headers: adminAuth,
        nowMs,
        body: { member_id: 'hajimi', display_name: 'Dup' },
      });
      assert.equal(dup.res.status, 409);

      // Newly minted token immediately authenticates /api/v1/ingest
      const ingestNew = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: { Authorization: `Bearer ${createA.json.token}` },
        nowMs: nowMs + 1000,
        body: makeIngestBody({ hourly: [] }),
      });
      assert.equal(ingestNew.res.status, 200);
      assert.equal(ingestNew.json.member_id, 'hajimi');

      // Create second member with default shares (5)
      const createB = await callApi(env, '/api/v1/admin/members', {
        method: 'POST',
        headers: adminAuth,
        nowMs,
        body: { member_id: 'bob', display_name: 'Bob', avatar_color: '#10b981' },
      });
      assert.equal(createB.res.status, 201);
      assert.equal(createB.json.member.quota_shares, 5);

      // 2. GET /api/v1/admin/overview -> NEVER returns ingest_token_hash
      const overview = await callApi(env, '/api/v1/admin/overview', { headers: adminAuth, nowMs });
      assert.equal(overview.res.status, 200);
      assert.equal(overview.json.members.length, 2);
      for (const m of overview.json.members) {
        assert.equal('ingest_token_hash' in m, false);
      }
      assert.equal(overview.json.pool_capacities.length, 2);
      assert.equal(overview.json.settings.pool_mode, 'shared');

      // 3. PUT /api/v1/admin/members/shares -> atomic batch + validation
      const badShares = await callApi(env, '/api/v1/admin/members/shares', {
        method: 'PUT',
        headers: adminAuth,
        nowMs,
        body: { items: [{ member_id: 'hajimi', quota_shares: 0.1 }] },
      });
      assert.equal(badShares.res.status, 400);

      const updShares = await callApi(env, '/api/v1/admin/members/shares', {
        method: 'PUT',
        headers: adminAuth,
        nowMs,
        body: {
          items: [
            { member_id: 'hajimi', quota_shares: 15, display_name: '大哈基米', avatar_color: '#6366f1' },
            { member_id: 'bob', quota_shares: 5 },
          ],
        },
      });
      assert.equal(updShares.res.status, 200);
      assert.equal(updShares.json.total_shares, 20);
      const hAfter = updShares.json.members.find((m) => m.member_id === 'hajimi');
      const bAfter = updShares.json.members.find((m) => m.member_id === 'bob');
      assert.equal(hAfter.share_pct, 75);
      assert.equal(hAfter.display_name, '大哈基米');
      assert.equal(bAfter.share_pct, 25);

      // 4. PATCH /api/v1/admin/members/:id -> deactivate & reactivate
      const patchDeact = await callApi(env, '/api/v1/admin/members/bob', {
        method: 'PATCH',
        headers: adminAuth,
        nowMs,
        body: { active: 0, display_name: 'Bob (Paused)' },
      });
      assert.equal(patchDeact.res.status, 200);
      assert.equal(patchDeact.json.member.active, false);
      assert.equal(patchDeact.json.member.share_pct, 0);
      assert.equal(patchDeact.json.total_shares, 15);

      // Deactivated member token rejected by /api/v1/ingest
      const ingestPaused = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: { Authorization: `Bearer ${createB.json.token}` },
        nowMs,
        body: makeIngestBody({ hourly: [] }),
      });
      assert.equal(ingestPaused.res.status, 401);

      // Reactivate Bob
      await callApi(env, '/api/v1/admin/members/bob', {
        method: 'PATCH',
        headers: adminAuth,
        nowMs,
        body: { active: 1 },
      });

      // 5. POST /api/v1/admin/members/:id/rotate-token (empty body supported)
      const rotate = await callApi(env, '/api/v1/admin/members/bob/rotate-token', {
        method: 'POST',
        headers: adminAuth,
        nowMs,
      });
      assert.equal(rotate.res.status, 200);
      assert.ok(rotate.json.token.startsWith('agy_mem_'));
      assert.notEqual(rotate.json.token, createB.json.token);
      assert.equal(rotate.json.config_json.autoUpdate, true);
      assert.equal(rotate.json.config_json.autoUpdateRepo, null);

      // Old token rejected, new token accepted
      const oldTokRes = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: { Authorization: `Bearer ${createB.json.token}` },
        nowMs,
        body: makeIngestBody({ hourly: [] }),
      });
      assert.equal(oldTokRes.res.status, 401);

      const newTokRes = await callApi(env, '/api/v1/ingest', {
        method: 'POST',
        headers: { Authorization: `Bearer ${rotate.json.token}` },
        nowMs,
        body: makeIngestBody({ hourly: [] }),
      });
      assert.equal(newTokRes.res.status, 200);

      // 6. PUT /api/v1/admin/pool-capacities -> set manual override, then clear with null
      const setOverride = await callApi(env, '/api/v1/admin/pool-capacities', {
        method: 'PUT',
        headers: adminAuth,
        nowMs,
        body: {
          pool_key: 'claude_gpt',
          override_eq_full_5h_usd: 30,
          override_eq_full_weekly_usd: 80,
        },
      });
      assert.equal(setOverride.res.status, 200);
      assert.equal(setOverride.json.pool_capacity.effective_eq_full_5h_usd, 30);
      assert.equal(setOverride.json.pool_capacity.effective_eq_full_weekly_usd, 80);
      assert.equal(setOverride.json.pool_capacity.source_5h, 'manual_override');
      assert.equal(setOverride.json.pool_capacity.source_weekly, 'manual_override');

      const clearOverride = await callApi(env, '/api/v1/admin/pool-capacities', {
        method: 'PUT',
        headers: adminAuth,
        nowMs,
        body: {
          pool_key: 'claude_gpt',
          override_eq_full_5h_usd: null,
          override_eq_full_weekly_usd: null,
        },
      });
      assert.equal(clearOverride.res.status, 200);
      assert.equal(clearOverride.json.pool_capacity.effective_eq_full_5h_usd, 24.6);
      assert.equal(clearOverride.json.pool_capacity.effective_eq_full_weekly_usd, 49.1);
      assert.equal(clearOverride.json.pool_capacity.source_weekly, 'default_baseline');

      // 7. PUT /api/v1/admin/settings (including latest_collector_version & release_download_url)
      const newCutoff = T0_MS + DAY_MS;
      const updSettings = await callApi(env, '/api/v1/admin/settings', {
        method: 'PUT',
        headers: adminAuth,
        nowMs,
        body: {
          tracking_start_ms: newCutoff,
          pool_mode: 'per_member',
          latest_collector_version: 'v1.4.2',
          release_download_url: 'https://github.com/example/agy-family/releases/latest',
        },
      });
      assert.equal(updSettings.res.status, 200);
      assert.equal(updSettings.json.settings.tracking_start_ms, newCutoff);
      assert.equal(updSettings.json.settings.pool_mode, 'per_member');
      assert.equal(updSettings.json.settings.latest_collector_version, '1.4.2');
      assert.equal(
        updSettings.json.settings.release_download_url,
        'https://github.com/example/agy-family/releases/latest',
      );

      // Invalid version / non-https release URL rejected
      const badVer = await callApi(env, '/api/v1/admin/settings', {
        method: 'PUT',
        headers: adminAuth,
        nowMs,
        body: { latest_collector_version: 'not-a-semver' },
      });
      assert.equal(badVer.res.status, 400);

      const badUrl = await callApi(env, '/api/v1/admin/settings', {
        method: 'PUT',
        headers: adminAuth,
        nowMs,
        body: { release_download_url: 'javascript:alert(1)' },
      });
      assert.equal(badUrl.res.status, 400);

      const healthAfter = await callApi(env, '/api/v1/health', { nowMs });
      assert.equal(healthAfter.json.tracking_start_ms, newCutoff);
      assert.equal(healthAfter.json.pool_mode, 'per_member');
      assert.equal(healthAfter.json.latest_collector_version, '1.4.2');
      assert.equal(
        healthAfter.json.release_download_url,
        'https://github.com/example/agy-family/releases/latest',
      );

      const summaryAfter = await callApi(env, '/api/v1/dashboard/summary', {
        headers: { Authorization: `Bearer ${env.FAMILY_VIEWER_TOKEN}` },
        nowMs,
      });
      assert.equal(summaryAfter.res.status, 200);
      assert.equal(summaryAfter.json.meta.latest_collector_version, '1.4.2');
      assert.equal(
        summaryAfter.json.meta.release_download_url,
        'https://github.com/example/agy-family/releases/latest',
      );

      // Clearing release_download_url with empty string works
      const clearUrl = await callApi(env, '/api/v1/admin/settings', {
        method: 'PUT',
        headers: adminAuth,
        nowMs,
        body: { release_download_url: '' },
      });
      assert.equal(clearUrl.res.status, 200);
      assert.equal(clearUrl.json.settings.release_download_url, '');

      // Stale older latest_collector_version in D1 auto-advances to deployed Worker version
      await env.DB.prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ('latest_collector_version', '1.0.0', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).bind(nowMs).run();
      const healthFloor = await callApi(env, '/api/v1/health', { nowMs });
      assert.equal(healthFloor.res.status, 200);
      assert.equal(healthFloor.json.latest_collector_version, healthFloor.json.version);
    } finally {
      env.DB.close();
    }
  });
});

describe('v1.4.0 release_sha256 Validation, Persistence & API Exposure', () => {
  it('normalizeReleaseSha256 validates and normalizes all valid and invalid inputs', () => {
    const validLower = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const validUpper = validLower.toUpperCase();

    assert.deepEqual(normalizeReleaseSha256(null), { ok: true, value: null });
    assert.deepEqual(normalizeReleaseSha256(''), { ok: true, value: null });
    assert.deepEqual(normalizeReleaseSha256('   \t\n  '), { ok: true, value: null });
    assert.deepEqual(normalizeReleaseSha256(validLower), { ok: true, value: validLower });
    assert.deepEqual(normalizeReleaseSha256(`  ${validUpper}  `), { ok: true, value: validLower });
    assert.deepEqual(normalizeReleaseSha256(`sha256:${validUpper}`), { ok: true, value: validLower });
    assert.deepEqual(normalizeReleaseSha256(`  SHA256:  ${validUpper}  `), { ok: true, value: validLower });

    const invalidInputs = [
      'abc123',
      `${validLower}0`,
      validLower.slice(0, 63),
      `${'g'.repeat(64)}`,
      'sha256:',
      'sha256:   ',
      `sha256:sha256:${validLower}`,
      `md5:${validLower}`,
      123456,
      true,
      {},
      [validLower],
      undefined,
    ];
    for (const bad of invalidInputs) {
      assert.deepEqual(normalizeReleaseSha256(bad), { ok: false }, `expected invalid for ${JSON.stringify(bad)}`);
    }
  });

  it('persists normalized release_sha256 across health, dashboard/summary, and admin/overview, enforces auth/validation, and clears via null or empty string', async () => {
    const env = createTestEnv();
    try {
      const nowMs = T0_MS + 10 * HOUR_MS;
      const adminAuth = { Authorization: `Bearer ${env.FAMILY_ADMIN_TOKEN}` };
      const viewerAuth = { Authorization: `Bearer ${env.FAMILY_VIEWER_TOKEN}` };
      const hexLower = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
      const hexWithPrefixUpper = `  SHA256: ${hexLower.toUpperCase()}  `;

      // Default state is null across all 3 read endpoints
      const initHealth = await callApi(env, '/api/v1/health', { nowMs });
      assert.equal(initHealth.res.status, 200);
      assert.equal(initHealth.json.version, '1.4.1');
      assert.equal(initHealth.json.latest_collector_version, '1.4.1');
      assert.equal(initHealth.json.release_sha256, null);

      const initSummary = await callApi(env, '/api/v1/dashboard/summary', { headers: viewerAuth, nowMs });
      assert.equal(initSummary.res.status, 200);
      assert.equal(initSummary.json.meta.release_sha256, null);

      const initOverview = await callApi(env, '/api/v1/admin/overview', { headers: adminAuth, nowMs });
      assert.equal(initOverview.res.status, 200);
      assert.equal(initOverview.json.settings.release_sha256, null);

      // Viewer role forbidden (403)
      const viewerPut = await callApi(env, '/api/v1/admin/settings', {
        method: 'PUT',
        headers: viewerAuth,
        nowMs,
        body: { release_sha256: hexLower },
      });
      assert.equal(viewerPut.res.status, 403);
      assert.equal(viewerPut.json.error.code, 'FORBIDDEN');

      // Invalid payloads rejected with 400 INVALID_PAYLOAD
      const invalidPayloads = [
        'deadbeef',
        `${hexLower}ff`,
        'z'.repeat(64),
        'sha256:',
        12345,
        { sha256: hexLower },
        [hexLower],
      ];
      for (const badVal of invalidPayloads) {
        const badRes = await callApi(env, '/api/v1/admin/settings', {
          method: 'PUT',
          headers: adminAuth,
          nowMs,
          body: { release_sha256: badVal },
        });
        assert.equal(badRes.res.status, 400);
        assert.equal(badRes.json.error.code, 'INVALID_PAYLOAD');
      }

      // Admin writes uppercase + sha256: prefixed 64-hex -> normalized to lowercase 64-hex
      const putValid = await callApi(env, '/api/v1/admin/settings', {
        method: 'PUT',
        headers: adminAuth,
        nowMs,
        body: { release_sha256: hexWithPrefixUpper },
      });
      assert.equal(putValid.res.status, 200);
      assert.equal(putValid.json.settings.release_sha256, hexLower);

      // Readable from health, dashboard/summary.meta, and admin/overview.settings
      const healthAfter = await callApi(env, '/api/v1/health', { nowMs });
      assert.equal(healthAfter.res.status, 200);
      assert.equal(healthAfter.json.release_sha256, hexLower);

      const summaryAfter = await callApi(env, '/api/v1/dashboard/summary', { headers: viewerAuth, nowMs });
      assert.equal(summaryAfter.res.status, 200);
      assert.equal(summaryAfter.json.meta.release_sha256, hexLower);

      const overviewAfter = await callApi(env, '/api/v1/admin/overview', { headers: adminAuth, nowMs });
      assert.equal(overviewAfter.res.status, 200);
      assert.equal(overviewAfter.json.settings.release_sha256, hexLower);

      // Clear via null -> returns null everywhere
      const clearNull = await callApi(env, '/api/v1/admin/settings', {
        method: 'PUT',
        headers: adminAuth,
        nowMs,
        body: { release_sha256: null },
      });
      assert.equal(clearNull.res.status, 200);
      assert.equal(clearNull.json.settings.release_sha256, null);

      const healthClearedNull = await callApi(env, '/api/v1/health', { nowMs });
      assert.equal(healthClearedNull.json.release_sha256, null);

      // Re-set with plain uppercase 64-hex, then clear via empty string ""
      const putPlainUpper = await callApi(env, '/api/v1/admin/settings', {
        method: 'PUT',
        headers: adminAuth,
        nowMs,
        body: { release_sha256: hexLower.toUpperCase() },
      });
      assert.equal(putPlainUpper.res.status, 200);
      assert.equal(putPlainUpper.json.settings.release_sha256, hexLower);

      const clearEmpty = await callApi(env, '/api/v1/admin/settings', {
        method: 'PUT',
        headers: adminAuth,
        nowMs,
        body: { release_sha256: '' },
      });
      assert.equal(clearEmpty.res.status, 200);
      assert.equal(clearEmpty.json.settings.release_sha256, null);

      const summaryClearedEmpty = await callApi(env, '/api/v1/dashboard/summary', { headers: viewerAuth, nowMs });
      assert.equal(summaryClearedEmpty.json.meta.release_sha256, null);

      const overviewClearedEmpty = await callApi(env, '/api/v1/admin/overview', { headers: adminAuth, nowMs });
      assert.equal(overviewClearedEmpty.json.settings.release_sha256, null);
    } finally {
      env.DB.close();
    }
  });
});

describe('v1.4.1 Admin Generated config_json Auto-Update & Repo Binding', () => {
  it('enables autoUpdate by default and extracts autoUpdateRepo from GitHub release_download_url on member create and token rotate', async () => {
    const env = createTestEnv();
    try {
      const nowMs = T0_MS + 10 * HOUR_MS;
      const adminAuth = { Authorization: `Bearer ${env.FAMILY_ADMIN_TOKEN}` };

      // 1. Without release_download_url -> autoUpdate: true, autoUpdateRepo: null
      const createUnset = await callApi(env, '/api/v1/admin/members', {
        method: 'POST',
        headers: adminAuth,
        nowMs,
        body: { member_id: 'alice', display_name: 'Alice', email: 'alice@gmail.com' },
      });
      assert.equal(createUnset.res.status, 201);
      assert.equal(createUnset.json.config_json.autoUpdate, true);
      assert.equal(createUnset.json.config_json.autoUpdateRepo, null);

      const rotateUnset = await callApi(env, '/api/v1/admin/members/alice/rotate-token', {
        method: 'POST',
        headers: adminAuth,
        nowMs: nowMs + 1000,
      });
      assert.equal(rotateUnset.res.status, 200);
      assert.equal(rotateUnset.json.config_json.autoUpdate, true);
      assert.equal(rotateUnset.json.config_json.autoUpdateRepo, null);

      // 2. With GitHub release_download_url -> extracts owner/repo on both create and rotate
      const setGithubUrl = await callApi(env, '/api/v1/admin/settings', {
        method: 'PUT',
        headers: adminAuth,
        nowMs: nowMs + 2000,
        body: { release_download_url: 'https://github.com/TwinPaws/antigravity-fairshare/releases/latest' },
      });
      assert.equal(setGithubUrl.res.status, 200);

      const createGithub = await callApi(env, '/api/v1/admin/members', {
        method: 'POST',
        headers: adminAuth,
        nowMs: nowMs + 3000,
        body: { member_id: 'bob', display_name: 'Bob', email: 'bob@gmail.com' },
      });
      assert.equal(createGithub.res.status, 201);
      assert.equal(createGithub.json.config_json.autoUpdate, true);
      assert.equal(createGithub.json.config_json.autoUpdateRepo, 'TwinPaws/antigravity-fairshare');

      const rotateGithub = await callApi(env, '/api/v1/admin/members/bob/rotate-token', {
        method: 'POST',
        headers: adminAuth,
        nowMs: nowMs + 4000,
      });
      assert.equal(rotateGithub.res.status, 200);
      assert.equal(rotateGithub.json.config_json.autoUpdate, true);
      assert.equal(rotateGithub.json.config_json.autoUpdateRepo, 'TwinPaws/antigravity-fairshare');

      // 3. With non-GitHub HTTPS release_download_url -> autoUpdate: true, autoUpdateRepo: null
      const setOtherUrl = await callApi(env, '/api/v1/admin/settings', {
        method: 'PUT',
        headers: adminAuth,
        nowMs: nowMs + 5000,
        body: { release_download_url: 'https://downloads.example.com/agy-family-client-v1.4.1.zip' },
      });
      assert.equal(setOtherUrl.res.status, 200);

      const rotateOther = await callApi(env, '/api/v1/admin/members/alice/rotate-token', {
        method: 'POST',
        headers: adminAuth,
        nowMs: nowMs + 6000,
      });
      assert.equal(rotateOther.res.status, 200);
      assert.equal(rotateOther.json.config_json.autoUpdate, true);
      assert.equal(rotateOther.json.config_json.autoUpdateRepo, null);
    } finally {
      env.DB.close();
    }
  });
});

describe('Live D1 Migration 002 Compatibility (v1 -> v1.1)', () => {
  it('migrates an existing v1 D1 schema with existing members cleanly to v1.1', async () => {
    const v1SchemaSql = `
      PRAGMA foreign_keys = ON;
      CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO app_settings VALUES ('timezone','Asia/Shanghai',1796832000000),('pool_mode','shared',1796832000000),('tracking_start_ms','1796832000000',1796832000000);
      CREATE TABLE members (
        member_id TEXT PRIMARY KEY, display_name TEXT NOT NULL, avatar_color TEXT NOT NULL DEFAULT '#3b82f6',
        ingest_token_hash TEXT NOT NULL UNIQUE, active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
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
    `;

    const db = new D1DatabaseShim(v1SchemaSql);
    const env = createTestEnv({ DB: db });
    try {
      // Seed an existing v1 member BEFORE running migration 002
      const hash = await sha256Hex('tok_legacy_member');
      await db
        .prepare(
          `INSERT INTO members (member_id, display_name, avatar_color, ingest_token_hash, active, created_at, updated_at)
           VALUES ('legacy1', 'Legacy User', '#3b82f6', ?, 1, ?, ?)`,
        )
        .bind(hash, T0_MS, T0_MS)
        .run();

      // Run migration 002
      const migrationSql = fs.readFileSync(MIGRATION_002_PATH, 'utf8');
      await db.exec(migrationSql);

      // Verify existing member now has default quota_shares = 5 and dashboard + admin work
      const dash = await callApi(env, '/api/v1/dashboard/summary', {
        headers: { Authorization: `Bearer ${env.FAMILY_VIEWER_TOKEN}` },
      });
      assert.equal(dash.res.status, 200);
      assert.equal(dash.json.members[0].quota_shares, 5);
      assert.equal(dash.json.members[0].share_pct, 100);
      assert.equal(dash.json.quota_allocation.total_shares, 5);
      assert.equal(dash.json.quota_allocation.pools.find((p) => p.pool_key === 'gemini').eq_full_usd, 2400);
      assert.equal(dash.json.quota_allocation.pools.find((p) => p.pool_key === 'claude_gpt').eq_full_usd, 49.1);
    } finally {
      env.DB.close();
    }
  });
});
