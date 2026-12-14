import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  aggregateStepsToHourly,
  assertNoPiiLeak,
  buildIngestPayload,
  resolveSyncWindow,
  toUtc8Bucket,
} from '../lib/aggregator.mjs';
import {
  DEFAULT_TRACKING_START_MS,
  discoverUsageMonitorPaths,
  getOrCreateEphemeralDeviceId,
  resolveConfig,
} from '../lib/config.mjs';
import { createPricingCatalogFromObject } from '../lib/pricing.mjs';

test('UTC+8 hourly bucketing and trackingStartMs (2026-12-10T00:00:00+08:00) midnight cutoff', () => {
  // 2026-12-09T15:59:59.999Z === 2026-12-09 23:59:59.999 UTC+8 (1ms before cutoff!)
  const beforeCutoffMs = DEFAULT_TRACKING_START_MS - 1;
  const atCutoffMs = DEFAULT_TRACKING_START_MS; // 2026-12-09T16:00:00.000Z === 2026-12-10 00:00:00 UTC+8

  const bBefore = toUtc8Bucket(beforeCutoffMs);
  assert.equal(bBefore.report_date, '2026-12-09');
  assert.equal(bBefore.bucket_hour, '2026-12-09 23:00');
  assert.equal(bBefore.bucket_start_ms % 3600000, 0);

  const bAt = toUtc8Bucket(atCutoffMs);
  assert.equal(bAt.report_date, '2026-12-10');
  assert.equal(bAt.bucket_hour, '2026-12-10 00:00');
  assert.equal(bAt.bucket_start_ms, DEFAULT_TRACKING_START_MS);

  const catalog = createPricingCatalogFromObject({
    schemaVersion: 1,
    pricing: {
      'claude-sonnet-4-6': { input: 3, cache: 0.3, output: 15, short: 'sonnet', family: 'Claude' },
      'gemini-4-argon-high': { input: 1, cache: 0.1, output: 5, short: 'argon', family: 'Gemini' },
    },
  });

  const hourly = aggregateStepsToHourly(
    [
      // Excluded by trackingStartMs cutoff
      {
        cascadeId: 'c-old',
        billingMs: beforeCutoffMs,
        flags: 4,
        modelKey: 'claude-sonnet-4-6',
        inputTokens: 50000,
        cacheReadTokens: 0,
        outputTokens: 10000,
        thinkingTokens: 0,
      },
      // Included in 2026-12-10 00:00 (conv c1, step 1)
      {
        cascadeId: 'c1',
        billingMs: atCutoffMs + 1000,
        flags: 4,
        modelKey: 'claude-sonnet-4-6',
        inputTokens: 10000,
        cacheReadTokens: 200000,
        outputTokens: 4000,
        thinkingTokens: 1500,
      },
      // Same hour, same conversation c1 -> sessions MUST stay 1!
      {
        cascadeId: 'c1',
        billingMs: atCutoffMs + 5000,
        flags: 4,
        modelKey: 'gemini-4-argon-high',
        inputTokens: 4000,
        cacheReadTokens: 50000,
        outputTokens: 2000,
        thinkingTokens: 500,
      },
      // Same hour, second conversation c2 -> sessions becomes 2!
      {
        cascadeId: 'c2',
        billingMs: atCutoffMs + 10000,
        flags: 4,
        modelKey: 'claude-sonnet-4-6',
        inputTokens: 5000,
        cacheReadTokens: 100000,
        outputTokens: 2000,
        thinkingTokens: 500,
      },
    ],
    catalog,
    { effectiveMinMs: DEFAULT_TRACKING_START_MS }
  );

  assert.equal(hourly.length, 1);
  const h = hourly[0];
  assert.equal(h.bucket_hour, '2026-12-10 00:00');
  assert.equal(h.report_date, '2026-12-10');
  assert.equal(h.totals.sessions, 2);
  assert.equal(h.totals.calls, 3);
  assert.equal(h.models.length, 2);

  // Verify accounting invariant: totals === sum(models)
  const sum = (key) => h.models.reduce((acc, m) => acc + m[key], 0);
  assert.equal(h.totals.calls, sum('calls'));
  assert.equal(h.totals.input_tokens, sum('input_tokens'));
  assert.equal(h.totals.cache_read_tokens, sum('cache_read_tokens'));
  assert.equal(h.totals.output_tokens, sum('output_tokens'));
  assert.equal(h.totals.thinking_tokens, sum('thinking_tokens'));
  assert.equal(h.totals.total_tokens, sum('total_tokens'));
  assert.ok(Math.abs(h.totals.cost_usd - sum('cost_usd')) < 1e-6);
  assert.ok(Math.abs(h.totals.saved_cost_usd - sum('saved_cost_usd')) < 1e-6);
  assert.equal('cache_write_tokens' in h.totals, false);
  assert.equal('cache_write_tokens' in h.models[0], false);
});

test('assertNoPiiLeak passes clean ingest payloads and rejects emails, paths, and forbidden keys', () => {
  const cleanPayload = buildIngestPayload({
    device: {
      device_id: 'win-8f3a1c2d',
      device_label: 'Office-Win',
      os: 'win32',
      is_ephemeral: false,
      account_mode: 'verified_account',
      collector_version: '1.0.0',
      usage_monitor_version: '1.6.2',
      sync_status: 'ok',
      sync_note: null,
    },
    syncWindow: { from_bucket_ms: DEFAULT_TRACKING_START_MS, to_bucket_ms: DEFAULT_TRACKING_START_MS + 3600000 },
    hourly: [],
    quotaSnapshot: null,
    sentAtMs: DEFAULT_TRACKING_START_MS + 3600000,
  });

  assert.equal(
    assertNoPiiLeak(cleanPayload, { forbiddenEmails: ['secret.member@gmail.com'] }),
    true
  );

  // Inject email into device_label -> must throw PII_VIOLATION
  const emailLeak = structuredClone(cleanPayload);
  emailLeak.device.device_label = 'Laptop of secret.member@gmail.com';
  assert.throws(
    () => assertNoPiiLeak(emailLeak, { forbiddenEmails: ['secret.member@gmail.com'] }),
    { code: 'PII_VIOLATION' }
  );

  // Inject local path into sync_note -> must throw PII_VIOLATION
  const pathLeak = structuredClone(cleanPayload);
  pathLeak.device.sync_note = 'Failed reading C:\\Users\\Admin\\secret.sqlite';
  assert.throws(() => assertNoPiiLeak(pathLeak), { code: 'PII_VIOLATION' });

  // Inject forbidden key -> must throw PII_VIOLATION
  const keyLeak = { ...cleanPayload, cascade_id: '1234-5678' };
  assert.throws(() => assertNoPiiLeak(keyLeak), { code: 'PII_VIOLATION' });

  // buildIngestPayload preserves valid rate_estimate and strips non-allowlisted fields (models, email, cascadeId)
  const withRateEstimate = buildIngestPayload({
    device: cleanPayload.device,
    syncWindow: cleanPayload.sync_window,
    hourly: [],
    quotaSnapshot: {
      observed_at_ms: DEFAULT_TRACKING_START_MS,
      is_stale: false,
      tier: { tier_id: 'ultra_20x', tier_name: 'Ultra', tier_multiplier: 20, plan_name: 'Google AI Ultra' },
      pools: [
        {
          pool_key: 'gemini',
          remaining_5h_pct: 90,
          reset_5h_ms: DEFAULT_TRACKING_START_MS + 3600000,
          remaining_weekly_pct: 80,
          reset_weekly_ms: DEFAULT_TRACKING_START_MS + 86400000,
          recent_points: [],
          rate_estimate: {
            eq_full_5h_usd: 600,
            eq_full_weekly_usd: 2400,
            rate_5h_pct_per_usd: 0.1667,
            rate_weekly_pct_per_usd: 0.0417,
            samples_5h: 46,
            samples_weekly: 36,
            source_5h: 'calibrated',
            source_weekly: 'calibrated',
            models: [{ model: 'Gemini 4 Neon' }],
            email: 'secret.member@gmail.com',
            cascade_id: 'should-be-stripped',
          },
        },
        {
          pool_key: 'claude_gpt',
          remaining_5h_pct: 70,
          reset_5h_ms: null,
          remaining_weekly_pct: 75,
          reset_weekly_ms: null,
          recent_points: [],
          rate_estimate: {
            eq_full_5h_usd: 0, // invalid -> entire rate_estimate omitted
            eq_full_weekly_usd: null,
          },
        },
      ],
    },
    sentAtMs: DEFAULT_TRACKING_START_MS + 3600000,
  });

  assert.deepEqual(withRateEstimate.quota_snapshot.pools[0].rate_estimate, {
    eq_full_5h_usd: 600,
    eq_full_weekly_usd: 2400,
    rate_5h_pct_per_usd: 0.1667,
    rate_weekly_pct_per_usd: 0.0417,
    samples_5h: 46,
    samples_weekly: 36,
    source_5h: 'calibrated',
    source_weekly: 'calibrated',
  });
  assert.equal('rate_estimate' in withRateEstimate.quota_snapshot.pools[1], false);
  assert.equal(
    assertNoPiiLeak(withRateEstimate, { forbiddenEmails: ['secret.member@gmail.com'] }),
    true
  );
});

test('resolveConfig respects priority CLI > AGY_FAMILY_* env > config file and supports --ephemeral isolation', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-config-test-'));
  try {
    const cfgPath = path.join(tmpDir, 'config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        endpoint: 'https://file.example.com',
        token: 'file-token',
        allowedAccounts: ['file@gmail.com'],
        deviceLabel: 'File-Label',
        syncDays: 5,
      })
    );

    // Priority: CLI > env > file
    const cfg = resolveConfig({
      argv: ['--config', cfgPath, '--device-label', 'CLI-Label'],
      env: {
        AGY_FAMILY_ENDPOINT: 'https://env.example.com',
        AGY_FAMILY_TOKEN: 'env-token',
        AGY_FAMILY_ACCOUNTS: 'env1@gmail.com, ENV2@gmail.com',
        AGY_FAMILY_DEVICE_LABEL: 'Env-Label',
      },
      cwd: tmpDir,
      collectorRoot: tmpDir,
    });
    assert.equal(cfg.endpoint, 'https://env.example.com');
    assert.equal(cfg.token, 'env-token');
    assert.deepEqual(cfg.allowedAccounts, ['env1@gmail.com', 'env2@gmail.com']);
    assert.equal(cfg.deviceLabel, 'CLI-Label');
    assert.equal(cfg.syncDays, 5);
    assert.equal(cfg.isEphemeral, false);

    // Zero-file Colab ephemeral mode with distinct container temp files
    const idFileA = path.join(tmpDir, 'container-a-id');
    const idFileB = path.join(tmpDir, 'container-b-id');
    const nowMs = Date.parse('2026-12-10T10:00:00Z');

    const idA1 = getOrCreateEphemeralDeviceId({ idFile: idFileA, nowMs });
    const idA2 = getOrCreateEphemeralDeviceId({ idFile: idFileA, nowMs });
    const idB1 = getOrCreateEphemeralDeviceId({ idFile: idFileB, nowMs });

    assert.match(idA1, /^colab-20261210-[0-9a-f]{6}$/);
    assert.equal(idA1, idA2, 'Same ephemeral container must reuse its cached /tmp device_id');
    assert.notEqual(idA1, idB1, 'Separate ephemeral containers must get isolated device_ids');

    const colabCfg = resolveConfig({
      argv: ['--ephemeral', '--ephemeral-id-file', idFileA],
      env: {
        AGY_FAMILY_TOKEN: 'colab-secret-token',
        AGY_FAMILY_ACCOUNTS: 'member@gmail.com',
      },
      cwd: path.join(tmpDir, 'no-config-dir'),
      collectorRoot: path.join(tmpDir, 'no-config-dir'),
      nowMs,
    });
    assert.equal(colabCfg.isEphemeral, true);
    assert.equal(colabCfg.deviceId, idA1);
    assert.equal(colabCfg.deviceLabel, 'Colab (Ubuntu)');
    assert.equal(colabCfg.endpoint, 'https://quota.example.com');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('discoverUsageMonitorPaths respects ANTIGRAVITY_GEMINI_DIR and USAGE_MONITOR_DATA_DIR', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-paths-test-'));
  try {
    const fakeGemini = path.join(tmpDir, 'custom-gemini');
    const ideData = path.join(fakeGemini, 'antigravity-ide', 'sidecar_data', 'usage-monitor', 'panel', 'data');
    fs.mkdirSync(ideData, { recursive: true });
    fs.writeFileSync(path.join(ideData, 'trajectory_store.sqlite'), '');

    const discovered = discoverUsageMonitorPaths({
      env: { ANTIGRAVITY_GEMINI_DIR: fakeGemini },
      homedir: tmpDir,
    });
    assert.equal(discovered.dataDir, ideData);
    assert.equal(discovered.pluginDir, path.join(fakeGemini, 'config', 'plugins', 'usage-monitor'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveSyncWindow auto-expands up to 30 days when lastSuccessAtMs is >5 days old and clamps at trackingStartMs', () => {
  const nowMs = Date.parse('2027-01-15T12:00:00+08:00');
  const twelveDaysAgo = nowMs - 12 * 86400000;
  const win = resolveSyncWindow({
    nowMs,
    trackingStartMs: DEFAULT_TRACKING_START_MS,
    syncDays: 7,
    lastSuccessAtMs: twelveDaysAgo,
  });
  // Gap is 12 days -> expands to 14 days (today - 14d), which is after 2026-12-10
  const expectedStart = Date.parse('2027-01-01T00:00:00+08:00');
  assert.equal(win.effectiveMinMs, expectedStart);

  // When nowMs is only 2 days after trackingStartMs, effectiveMinMs clamps at trackingStartMs
  const earlyNow = DEFAULT_TRACKING_START_MS + 2 * 86400000;
  const clamped = resolveSyncWindow({
    nowMs: earlyNow,
    trackingStartMs: DEFAULT_TRACKING_START_MS,
    syncDays: 7,
  });
  assert.equal(clamped.effectiveMinMs, DEFAULT_TRACKING_START_MS);
});

test('buildIngestPayload allowlist-sanitizes rate_estimate.model_multipliers, preserves 1x hourly cost_usd, and assertNoPiiLeak blocks injected PII', () => {
  const catalog = createPricingCatalogFromObject({
    schemaVersion: 1,
    pricing: {
      'gemini-4-carbon-high': { input: 2, cache: 0.2, output: 12, short: 'carbon-4-high', family: 'Gemini' },
    },
  });

  // 1M input ($2) + 1M output ($12) = $14.00 raw 1x API cost
  const hourly = aggregateStepsToHourly(
    [
      {
        cascadeId: 'conv-carbon',
        billingMs: DEFAULT_TRACKING_START_MS + 1000,
        flags: 4,
        modelKey: 'gemini-4-carbon-high',
        inputTokens: 1_000_000,
        cacheReadTokens: 0,
        outputTokens: 1_000_000,
        thinkingTokens: 0,
      },
    ],
    catalog,
    { effectiveMinMs: DEFAULT_TRACKING_START_MS }
  );

  // Build 35 valid multipliers plus poisoned/invalid entries to test cap (32) and strict allowlist
  const rawMultipliers = [
    {
      series_key: 'gemini-4-carbon',
      model_label: 'Gemini 4 Carbon',
      multiplier: 3,
      samples: 40,
      email: 'leak@gmail.com',
      cascade_id: 'secret-cascade',
    },
    {
      // Poisoned email in model_label -> stripped by allowlist
      series_key: 'bad-email-model',
      model_label: 'leak@gmail.com',
      multiplier: 2,
      samples: 10,
    },
    {
      // Poisoned path in model_label -> stripped by allowlist
      series_key: 'bad-path-model',
      model_label: 'C:\\Users\\Alice\\model',
      multiplier: 2,
      samples: 10,
    },
    {
      // Out-of-bounds multiplier (>20) -> stripped
      series_key: 'too-high-mult',
      model_label: 'Too High',
      multiplier: 25,
      samples: 10,
    },
    {
      // Samples < 5 -> stripped
      series_key: 'too-few-samples',
      model_label: 'Too Few',
      multiplier: 2,
      samples: 4,
    },
    {
      // Non-integer samples -> stripped
      series_key: 'float-samples',
      model_label: 'Float Samples',
      multiplier: 2,
      samples: 10.5,
    },
  ];
  for (let i = 1; i <= 35; i += 1) {
    rawMultipliers.push({
      series_key: `zz-model-${String(i).padStart(2, '0')}`,
      model_label: `ZZ Model ${i}`,
      multiplier: 1.5,
      samples: 10 + i,
    });
  }

  const payload = buildIngestPayload({
    device: {
      device_id: 'win-mult-test',
      device_label: 'Win-Test',
      os: 'win32',
      is_ephemeral: false,
      account_mode: 'verified_account',
      collector_version: '1.4.0',
      usage_monitor_version: '1.6.2',
      sync_status: 'ok',
      sync_note: null,
    },
    syncWindow: {
      from_bucket_ms: DEFAULT_TRACKING_START_MS,
      to_bucket_ms: DEFAULT_TRACKING_START_MS + 3600000,
    },
    hourly,
    quotaSnapshot: {
      observed_at_ms: DEFAULT_TRACKING_START_MS + 60000,
      is_stale: false,
      tier: { tier_id: 'ultra_20x', tier_name: 'Ultra 20x', tier_multiplier: 20, plan_name: 'Google AI Ultra' },
      pools: [
        {
          pool_key: 'gemini',
          remaining_5h_pct: 90,
          reset_5h_ms: DEFAULT_TRACKING_START_MS + 3600000,
          remaining_weekly_pct: 80,
          reset_weekly_ms: DEFAULT_TRACKING_START_MS + 86400000,
          recent_points: [],
          rate_estimate: {
            eq_full_5h_usd: null,
            eq_full_weekly_usd: null,
            model_multipliers: rawMultipliers,
          },
        },
      ],
    },
    sentAtMs: DEFAULT_TRACKING_START_MS + 60000,
  });

  // Hourly model cost MUST remain unmultiplied 1x API list cost ($14.00, NOT $42.00)
  assert.equal(payload.hourly[0].models[0].cost_usd, 14);
  assert.equal(payload.hourly[0].totals.cost_usd, 14);

  // rate_estimate preserved when eq_full_* are null but model_multipliers is non-empty, capped at 32
  const re = payload.quota_snapshot.pools[0].rate_estimate;
  assert.ok(re);
  assert.equal(re.eq_full_5h_usd, null);
  assert.equal(re.eq_full_weekly_usd, null);
  assert.equal(re.model_multipliers.length, 32);
  assert.deepEqual(re.model_multipliers[0], {
    series_key: 'gemini-4-carbon',
    model_label: 'Gemini 4 Carbon',
    multiplier: 3,
    samples: 40,
  });
  assert.equal(assertNoPiiLeak(payload, { forbiddenEmails: ['leak@gmail.com'] }), true);

  // Direct injection into payload.quota_snapshot.pools[0].rate_estimate.model_multipliers MUST be blocked by assertNoPiiLeak
  const emailInjected = structuredClone(payload);
  emailInjected.quota_snapshot.pools[0].rate_estimate.model_multipliers[0].model_label = 'secret@gmail.com';
  assert.throws(
    () => assertNoPiiLeak(emailInjected, { forbiddenEmails: ['secret@gmail.com'] }),
    { code: 'PII_VIOLATION' }
  );

  const pathInjected = structuredClone(payload);
  pathInjected.quota_snapshot.pools[0].rate_estimate.model_multipliers[0].model_label = 'C:\\Users\\Admin\\secret';
  assert.throws(() => assertNoPiiLeak(pathInjected), { code: 'PII_VIOLATION' });

  const keyInjected = structuredClone(payload);
  keyInjected.quota_snapshot.pools[0].rate_estimate.model_multipliers[0].email = 'user@example.com';
  assert.throws(() => assertNoPiiLeak(keyInjected), { code: 'PII_VIOLATION' });
});
