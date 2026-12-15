import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { aggregateStepsToHourly, assertNoPiiLeak, buildIngestPayload } from '../lib/aggregator.mjs';
import { createPricingCatalogFromObject } from '../lib/pricing.mjs';
import {
  collectUsageAndQuota,
  compactRecentPoints,
  extractCliStatusRateEstimates,
  extractQuotaSnapshot,
  extractSqliteUsage,
  normalizeRateEstimate,
  resolveStepQuotaBillingMs,
  STEP_FLAGS,
} from '../lib/usage-adapter.mjs';

function createFixtureSqlite(dbPath, { schemaVersion = '1', conversations = [], steps = [] } = {}) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE ledger_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE conversations (
      cascade_id TEXT PRIMARY KEY,
      lower_id TEXT NOT NULL UNIQUE,
      is_archived INTEGER NOT NULL DEFAULT 0,
      step_count INTEGER NOT NULL DEFAULT 0,
      write_seq INTEGER NOT NULL DEFAULT 0,
      updated_at_ms INTEGER NOT NULL DEFAULT 0,
      meta_json TEXT NOT NULL
    );
    CREATE TABLE steps (
      cascade_id TEXT NOT NULL,
      pos INTEGER NOT NULL,
      accounting_json TEXT NOT NULL,
      detail_json TEXT,
      PRIMARY KEY (cascade_id, pos)
    );
  `);
  if (schemaVersion !== null) {
    db.prepare('INSERT INTO ledger_meta (key, value) VALUES (?, ?)').run('schema_version', schemaVersion);
  }
  const insConv = db.prepare(
    'INSERT INTO conversations (cascade_id, lower_id, updated_at_ms, meta_json) VALUES (?, ?, ?, ?)'
  );
  for (const c of conversations) {
    insConv.run(c.cascadeId, c.cascadeId.toLowerCase(), c.updatedAtMs, JSON.stringify(c.meta || {}));
  }
  const insStep = db.prepare(
    'INSERT INTO steps (cascade_id, pos, accounting_json) VALUES (?, ?, ?)'
  );
  for (const s of steps) {
    insStep.run(s.cascadeId, s.pos, JSON.stringify(s.tuple));
  }
  db.close();
}

function makeTuple({
  stepIndex = 0,
  createdAtMs,
  flags = STEP_FLAGS.COMPLETE,
  modelKey = 'claude-sonnet-4-6',
  responseModel = null,
  apiProvider = 'anthropic',
  displayName = 'Sonnet',
  inputTokens = 1000,
  cacheReadTokens = 5000,
  outputTokens = 400,
  thinkingTokens = 150,
  totalDurationSec = 10,
  accountOverride = null,
}) {
  return [
    stepIndex,
    createdAtMs,
    flags,
    modelKey,
    responseModel,
    apiProvider,
    displayName,
    'api',
    1,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    thinkingTokens,
    Math.max(0, outputTokens - thinkingTokens),
    totalDurationSec,
    50,
    0.5,
    'ok',
    1,
    accountOverride,
    null,
  ];
}

test('resolveStepQuotaBillingMs caps totalDurationSec at 600s', () => {
  const base = 1796882400000;
  assert.equal(resolveStepQuotaBillingMs(base, 12.5), base + 12500);
  assert.equal(resolveStepQuotaBillingMs(base, 999), base + 600000);
  assert.equal(resolveStepQuotaBillingMs(base, -5), base);
  assert.equal(resolveStepQuotaBillingMs(base, null), base);
});

test('extractSqliteUsage filters multi-accounts, handles steps[19] switch, skips flags&128, preserves flags&2', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sqlite-test-'));
  try {
    const dbPath = path.join(tmpDir, 'trajectory_store.sqlite');
    const tBase = Date.parse('2026-12-10T06:00:00Z'); // 2026-12-10 14:00 UTC+8

    createFixtureSqlite(dbPath, {
      conversations: [
        { cascadeId: 'conv-family', updatedAtMs: tBase + 50000, meta: { accountName: 'Family.One@Gmail.com' } },
        { cascadeId: 'conv-personal', updatedAtMs: tBase + 50000, meta: { accountName: 'personal@gmail.com' } },
      ],
      steps: [
        // 1. Valid family step inherited from conv meta
        { cascadeId: 'conv-family', pos: 0, tuple: makeTuple({ createdAtMs: tBase, inputTokens: 1000, totalDurationSec: 30 }) },
        // 2. Mid-session switch to personal account via steps[19] -> MUST be excluded!
        { cascadeId: 'conv-family', pos: 1, tuple: makeTuple({ createdAtMs: tBase + 1000, inputTokens: 9999, accountOverride: 'personal@gmail.com' }) },
        // 3. Failed attempt (flags & 128) -> MUST be skipped!
        { cascadeId: 'conv-family', pos: 2, tuple: makeTuple({ createdAtMs: tBase + 2000, flags: STEP_FLAGS.FAILED_ATTEMPT | STEP_FLAGS.COMPLETE, inputTokens: 8888 }) },
        // 4. Image gen step (flags & 2) -> MUST be included with flags intact
        { cascadeId: 'conv-family', pos: 3, tuple: makeTuple({ createdAtMs: tBase + 3000, flags: STEP_FLAGS.IMAGE_GEN | STEP_FLAGS.COMPLETE, modelKey: 'gemini-3-pro-image', inputTokens: 500, outputTokens: 200 }) },
        // 5. Personal conversation, step 0 belongs to personal -> excluded
        { cascadeId: 'conv-personal', pos: 0, tuple: makeTuple({ createdAtMs: tBase + 4000, inputTokens: 7777 }) },
        // 6. Personal conversation, mid-session switch TO family via steps[19] -> MUST be included!
        { cascadeId: 'conv-personal', pos: 1, tuple: makeTuple({ createdAtMs: tBase + 5000, inputTokens: 300, totalDurationSec: 1200, accountOverride: 'family.one@gmail.com' }) },
      ],
    });

    const beforeTmpSet = new Set(
      fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('agy-family-db-'))
    );

    const result = extractSqliteUsage({
      dbPath,
      allowedAccounts: ['family.one@gmail.com'],
      effectiveMinMs: tBase - 3600000,
      copyDb: true,
    });

    assert.equal(result.status, 'ok');
    assert.equal(result.usedSnapshotCopy, true);
    assert.equal(result.steps.length, 3);
    assert.equal(result.stats.skippedFailed, 1);
    assert.equal(result.stats.skippedAccount, 2);

    // Check billingMs offset & cap (step 0: +30s, step 6: +600s cap)
    assert.equal(result.steps[0].billingMs, tBase + 30000);
    assert.equal(result.steps[1].flags & STEP_FLAGS.IMAGE_GEN, STEP_FLAGS.IMAGE_GEN);
    assert.equal(result.steps[2].billingMs, tBase + 5000 + 600000);
    assert.equal(result.steps[2].inputTokens, 300);

    // Ensure snapshot temp directories created by this test were cleaned up
    const leftoverTmp = fs
      .readdirSync(os.tmpdir())
      .filter((name) => name.startsWith('agy-family-db-') && !beforeTmpSet.has(name));
    assert.equal(leftoverTmp.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extractSqliteUsage returns schema_warn gracefully when ledger_meta.schema_version drifts', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-schema-warn-'));
  try {
    const dbPath = path.join(tmpDir, 'trajectory_store.sqlite');
    createFixtureSqlite(dbPath, { schemaVersion: '2' });

    const res = extractSqliteUsage({
      dbPath,
      allowedAccounts: ['family@gmail.com'],
    });
    assert.equal(res.status, 'schema_warn');
    assert.equal(res.schemaVersion, '2');
    assert.deepEqual(res.steps, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extractQuotaSnapshot & compactRecentPoints preserve >=5% bonus-reset jumps within 48 points', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-quota-test-'));
  try {
    const nowMs = Date.parse('2026-12-10T12:00:00Z');
    const historyPath = path.join(tmpDir, 'account_quota_history.json');

    // Generate 120 points over the last 24h (one every 12 minutes), with a bonus weekly jump at index 70
    const points = [];
    for (let i = 0; i < 120; i += 1) {
      const ts = nowMs - (119 - i) * 12 * 60 * 1000;
      const remWk = i < 70 ? 70 - i * 0.2 : 98 - (i - 70) * 0.1;
      points.push([ts, 80 - (i % 20), Number(remWk.toFixed(2))]);
    }
    // Also add an old point > 24h ago that must be filtered out
    points.unshift([nowMs - 26 * 3600 * 1000, 99, 99]);

    const compacted = compactRecentPoints(points, nowMs, 48);
    assert.ok(compacted.length <= 48, `Expected <= 48 points, got ${compacted.length}`);
    assert.ok(compacted.every((pt) => pt[0] >= nowMs - 86400000));
    // Verify the exact jump point (ts at i=70) AND its predecessor (i=69) were preserved
    const jumpTs = nowMs - (119 - 70) * 12 * 60 * 1000;
    const prevJumpTs = nowMs - (119 - 69) * 12 * 60 * 1000;
    assert.ok(compacted.some((pt) => pt[0] === jumpTs), 'Jump point must be preserved');
    assert.ok(compacted.some((pt) => pt[0] === prevJumpTs), 'Pre-jump point must be preserved');

    // Write full account_quota_history.json with personal + family account
    fs.writeFileSync(
      historyPath,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: new Date(nowMs - 60000).toISOString(),
        accounts: {
          'personal@gmail.com': {
            updatedAtMs: nowMs,
            latestSnapshot: {
              fetchedAt: new Date(nowMs).toISOString(),
              pools: [{ poolKey: 'gemini', poolLabel: 'Gemini', remainingPct: 10, weeklyRemainingPct: 10 }],
            },
          },
          'Family@Gmail.com': {
            updatedAtMs: nowMs - 120000,
            pools: {
              Gemini: { label: 'Gemini', reset5hMs: nowMs + 7200000, resetWeeklyMs: nowMs + 5 * 86400000, points },
              'Claude & GPT': { label: 'Claude & GPT', reset5hMs: nowMs + 3600000, resetWeeklyMs: nowMs + 5 * 86400000, points: [[nowMs - 600000, 64, 78]] },
            },
            latestSnapshot: {
              fetchedAt: new Date(nowMs - 60000).toISOString(),
              tierId: 'ultra_20x',
              tierName: 'Ultra 20x',
              tierMultiplier: 20,
              planName: 'Google AI Ultra',
              pools: [
                { poolKey: 'gemini', poolLabel: 'Gemini', remainingPct: 82, weeklyRemainingPct: 91.5 },
                { poolKey: 'claude-gpt', poolLabel: 'Claude & GPT', remainingPct: 64, weeklyRemainingPct: 78 },
              ],
            },
          },
        },
      })
    );

    const extracted = extractQuotaSnapshot({
      quotaHistoryPath: historyPath,
      allowedAccounts: ['family@gmail.com'],
      nowMs,
    });
    assert.equal(extracted.found, true);
    assert.equal(extracted.matchedAccountCount, 1);
    assert.equal(extracted.snapshot.is_stale, false);
    assert.equal(extracted.snapshot.tier.tier_multiplier, 20);
    assert.equal(extracted.snapshot.pools.length, 2);
    assert.equal(extracted.snapshot.pools[0].pool_key, 'gemini');
    assert.equal(extracted.snapshot.pools[0].remaining_5h_pct, 82);
    assert.equal(extracted.snapshot.pools[0].reset_5h_ms, nowMs + 7200000);
    assert.ok(extracted.snapshot.pools[0].recent_points.length <= 48);
    assert.equal(extracted.snapshot.pools[1].pool_key, 'claude_gpt');
    assert.equal(extracted.snapshot.pools[1].remaining_weekly_pct, 78);

    // Check stale threshold (> 6 hours)
    const staleExtracted = extractQuotaSnapshot({
      quotaHistoryPath: historyPath,
      allowedAccounts: ['family@gmail.com'],
      nowMs: nowMs + 7 * 3600 * 1000,
    });
    assert.equal(staleExtracted.snapshot.is_stale, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('collectUsageAndQuota falls back gracefully to cli-fallback in headless Colab when SQLite is absent', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cli-fallback-'));
  try {
    const nowMs = Date.parse('2026-12-10T10:00:00Z');
    const res = collectUsageAndQuota({
      source: 'auto',
      dbPath: path.join(tmpDir, 'nonexistent.sqlite'),
      quotaHistoryPath: path.join(tmpDir, 'nonexistent-quota.json'),
      pluginDir: tmpDir,
      allowedAccounts: ['family@gmail.com'],
      effectiveMinMs: Date.parse('2026-12-10T00:00:00+08:00'),
      nowMs,
      cliRunner: () =>
        JSON.stringify({
          days: [
            {
              date: '2026-12-10',
              models: [
                {
                  modelId: 'claude-sonnet-4-6',
                  calls: 5,
                  inputTokens: 12000,
                  cacheReadTokens: 80000,
                  outputTokens: 3000,
                  thinkingTokens: 1000,
                },
              ],
            },
          ],
        }),
    });

    assert.equal(res.accountMode, 'assumed_single_account');
    assert.equal(res.syncStatus, 'cli_fallback');
    assert.equal(res.usage.steps.length, 1);
    assert.equal(res.usage.steps[0].callsOverride, 5);
    assert.equal(res.quota.snapshot, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function makeCliStatusSnapshotFixture(nowMs, overrides = {}) {
  return {
    updatedAtMs: nowMs - 10000,
    runningCount: 1,
    waitingCascadeIds: ['secret-cascade-id-123'],
    activeConversation:
      overrides.activeConversation !== undefined
        ? overrides.activeConversation
        : {
            cascadeId: '00000000-0000-4000-8000-000000000001',
            email: 'family.ultra@gmail.com',
          },
    quotas: {
      meta: {
        fetchedAtMs: nowMs - 30000,
        hasOfficialData: true,
        isStale: false,
        refreshFailed: false,
        error: null,
        ...(overrides.meta || {}),
      },
      pools: overrides.pools || [
        {
          poolKey: 'Gemini',
          poolLabel: 'Gemini',
          family: 'Gemini',
          rateEstimate: {
            rate5hPctPerUsd: 0.1667,
            rateWeeklyPctPerUsd: 0.0417,
            eqFull5hUsd: 600,
            eqFullWeeklyUsd: 2400,
            eqFull5hTokens: 728056305,
            eqFullWeeklyTokens: 3827418756,
            samples5h: 46,
            samplesWeekly: 36,
            source5h: 'calibrated',
            sourceWeekly: 'calibrated',
            email: 'leak@gmail.com',
          },
        },
        {
          poolKey: 'Claude & GPT',
          poolLabel: 'Claude & GPT',
          family: 'Claude & GPT',
          rateEstimate: {
            rate5hPctPerUsd: 4.073,
            rateWeeklyPctPerUsd: 2.0366,
            eqFull5hUsd: 24.6,
            eqFullWeeklyUsd: 49.1,
            samples5h: 55,
            samplesWeekly: 57,
            source5h: 'calibrated',
            sourceWeekly: 'calibrated',
          },
        },
      ],
    },
  };
}

function makeQuotaHistoryFixture(nowMs, { familyUpdatedAtMs, personalUpdatedAtMs = null }) {
  const accounts = {
    'Family.Ultra@Gmail.com': {
      updatedAtMs: familyUpdatedAtMs,
      pools: {
        Gemini: {
          label: 'Gemini',
          reset5hMs: nowMs + 7200000,
          resetWeeklyMs: nowMs + 5 * 86400000,
          points: [[familyUpdatedAtMs, 98.9, 84.4]],
        },
        'Claude & GPT': {
          label: 'Claude & GPT',
          reset5hMs: nowMs + 3600000,
          resetWeeklyMs: nowMs + 5 * 86400000,
          points: [[familyUpdatedAtMs, 74, 84.1]],
        },
      },
      latestSnapshot: {
        fetchedAt: familyUpdatedAtMs,
        tierId: 'ultra_20x',
        tierName: 'Google AI Ultra',
        tierMultiplier: 20,
        planName: 'Google AI Ultra',
        pools: [
          { poolKey: 'gemini', poolLabel: 'Gemini', remainingPct: 98.9, weeklyRemainingPct: 84.4 },
          { poolKey: 'claude-gpt', poolLabel: 'Claude & GPT', remainingPct: 74, weeklyRemainingPct: 84.1 },
        ],
      },
    },
  };

  if (personalUpdatedAtMs !== null) {
    accounts['personal.pro@gmail.com'] = {
      updatedAtMs: personalUpdatedAtMs,
      pools: {
        Gemini: { label: 'Gemini', points: [[personalUpdatedAtMs, 50, 50]] },
      },
      latestSnapshot: {
        fetchedAt: personalUpdatedAtMs,
        tierName: 'Google AI Pro',
        pools: [{ poolKey: 'gemini', poolLabel: 'Gemini', remainingPct: 50, weeklyRemainingPct: 50 }],
      },
    };
  }

  return {
    schemaVersion: 1,
    updatedAt: new Date(nowMs - 10000).toISOString(),
    accounts,
  };
}

test('extractQuotaSnapshot attaches calibrated rate_estimate for matching family account and passes assertNoPiiLeak', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-rate-est-ok-'));
  try {
    const nowMs = Date.parse('2026-12-12T04:00:00Z');
    const historyPath = path.join(tmpDir, 'account_quota_history.json');
    const cliStatusPath = path.join(tmpDir, 'cli-status-snapshot.json');

    // Family account updated MORE recently than personal Pro account -> SAFE to attach!
    fs.writeFileSync(
      historyPath,
      JSON.stringify(
        makeQuotaHistoryFixture(nowMs, {
          familyUpdatedAtMs: nowMs - 20000,
          personalUpdatedAtMs: nowMs - 3600000,
        })
      )
    );
    fs.writeFileSync(cliStatusPath, JSON.stringify(makeCliStatusSnapshotFixture(nowMs)));

    const extracted = extractQuotaSnapshot({
      quotaHistoryPath: historyPath,
      allowedAccounts: ['family.ultra@gmail.com'],
      nowMs,
    });

    assert.equal(extracted.found, true);
    assert.equal(extracted.snapshot.pools.length, 2);

    const gemini = extracted.snapshot.pools.find((p) => p.pool_key === 'gemini');
    const claude = extracted.snapshot.pools.find((p) => p.pool_key === 'claude_gpt');

    assert.deepEqual(gemini.rate_estimate, {
      eq_full_5h_usd: 600,
      eq_full_weekly_usd: 2400,
      rate_5h_pct_per_usd: 0.1667,
      rate_weekly_pct_per_usd: 0.0417,
      samples_5h: 46,
      samples_weekly: 36,
      source_5h: 'calibrated',
      source_weekly: 'calibrated',
    });
    assert.equal('models' in gemini.rate_estimate, false);

    assert.deepEqual(claude.rate_estimate, {
      eq_full_5h_usd: 24.6,
      eq_full_weekly_usd: 49.1,
      rate_5h_pct_per_usd: 4.073,
      rate_weekly_pct_per_usd: 2.0366,
      samples_5h: 55,
      samples_weekly: 57,
      source_5h: 'calibrated',
      source_weekly: 'calibrated',
    });

    // Build full ingest payload and verify allowlist + PII guard pass
    const payload = buildIngestPayload({
      device: {
        device_id: 'win-test01',
        device_label: 'Win-PC',
        os: 'win32',
        is_ephemeral: false,
        account_mode: 'verified_account',
        collector_version: '1.0.0',
        usage_monitor_version: '1.6.2',
        sync_status: 'ok',
        sync_note: null,
      },
      syncWindow: { from_bucket_ms: nowMs - 3600000, to_bucket_ms: nowMs },
      hourly: [],
      quotaSnapshot: extracted.snapshot,
      sentAtMs: nowMs,
    });

    assert.deepEqual(payload.quota_snapshot.pools[0].rate_estimate, gemini.rate_estimate);
    assert.deepEqual(payload.quota_snapshot.pools[1].rate_estimate, claude.rate_estimate);
    assert.equal(
      assertNoPiiLeak(payload, {
        forbiddenEmails: [
          'family.ultra@gmail.com',
          'personal.pro@gmail.com',
          'should-never-leak@gmail.com',
          'leak@gmail.com',
        ],
        forbiddenStrings: ['00000000-0000-4000-8000-000000000001', 'secret-cascade-id-123'],
      }),
      true
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extractQuotaSnapshot anti-contamination guard omits rate_estimate when non-family account updated more recently or at same time', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-rate-est-guard-'));
  try {
    const nowMs = Date.parse('2026-12-12T04:00:00Z');
    const historyPath = path.join(tmpDir, 'account_quota_history.json');
    const cliStatusPath = path.join(tmpDir, 'cli-status-snapshot.json');

    // cli-status-snapshot has personal Pro $100/wk values
    fs.writeFileSync(
      cliStatusPath,
      JSON.stringify(
        makeCliStatusSnapshotFixture(nowMs, {
          pools: [
            {
              poolKey: 'Gemini',
              poolLabel: 'Gemini',
              rateEstimate: {
                eqFull5hUsd: 25,
                eqFullWeeklyUsd: 100,
                rate5hPctPerUsd: 4,
                rateWeeklyPctPerUsd: 1,
                samples5h: 20,
                samplesWeekly: 20,
                source5h: 'calibrated',
                sourceWeekly: 'calibrated',
              },
            },
          ],
        })
      )
    );

    // Case 1: personal account updated MORE recently than family account
    fs.writeFileSync(
      historyPath,
      JSON.stringify(
        makeQuotaHistoryFixture(nowMs, {
          familyUpdatedAtMs: nowMs - 120000,
          personalUpdatedAtMs: nowMs - 10000,
        })
      )
    );
    const resMoreRecent = extractQuotaSnapshot({
      quotaHistoryPath: historyPath,
      allowedAccounts: ['family.ultra@gmail.com'],
      nowMs,
    });
    assert.equal(resMoreRecent.snapshot.pools.length, 2);
    for (const pool of resMoreRecent.snapshot.pools) {
      assert.equal('rate_estimate' in pool, false, 'Must omit rate_estimate when personal account is more recent');
    }

    // Case 2: personal account updated at the EXACT SAME timestamp (tie)
    fs.writeFileSync(
      historyPath,
      JSON.stringify(
        makeQuotaHistoryFixture(nowMs, {
          familyUpdatedAtMs: nowMs - 10000,
          personalUpdatedAtMs: nowMs - 10000,
        })
      )
    );
    const resTie = extractQuotaSnapshot({
      quotaHistoryPath: historyPath,
      allowedAccounts: ['family.ultra@gmail.com'],
      nowMs,
    });
    for (const pool of resTie.snapshot.pools) {
      assert.equal('rate_estimate' in pool, false, 'Must omit rate_estimate on timestamp tie with non-family account');
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extractQuotaSnapshot omits rate_estimate gracefully when cli-status-snapshot.json is missing, stale, failed, corrupt, or uncalibrated', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-rate-est-stale-'));
  try {
    const nowMs = Date.parse('2026-12-12T04:00:00Z');
    const historyPath = path.join(tmpDir, 'account_quota_history.json');
    const cliStatusPath = path.join(tmpDir, 'cli-status-snapshot.json');

    fs.writeFileSync(
      historyPath,
      JSON.stringify(makeQuotaHistoryFixture(nowMs, { familyUpdatedAtMs: nowMs - 10000 }))
    );

    // 1. Missing cli-status-snapshot.json
    const resMissing = extractQuotaSnapshot({
      quotaHistoryPath: historyPath,
      allowedAccounts: ['family.ultra@gmail.com'],
      nowMs,
    });
    assert.equal(resMissing.snapshot.pools.length, 2);
    assert.equal('rate_estimate' in resMissing.snapshot.pools[0], false);

    // 2. isStale: true
    fs.writeFileSync(
      cliStatusPath,
      JSON.stringify(makeCliStatusSnapshotFixture(nowMs, { meta: { isStale: true } }))
    );
    const resIsStale = extractQuotaSnapshot({
      quotaHistoryPath: historyPath,
      allowedAccounts: ['family.ultra@gmail.com'],
      nowMs,
    });
    assert.equal('rate_estimate' in resIsStale.snapshot.pools[0], false);

    // 3. refreshFailed: true
    fs.writeFileSync(
      cliStatusPath,
      JSON.stringify(makeCliStatusSnapshotFixture(nowMs, { meta: { refreshFailed: true } }))
    );
    const resRefreshFailed = extractQuotaSnapshot({
      quotaHistoryPath: historyPath,
      allowedAccounts: ['family.ultra@gmail.com'],
      nowMs,
    });
    assert.equal('rate_estimate' in resRefreshFailed.snapshot.pools[0], false);

    // 4. fetchedAtMs older than 6 hours
    fs.writeFileSync(
      cliStatusPath,
      JSON.stringify(
        makeCliStatusSnapshotFixture(nowMs, {
          meta: { fetchedAtMs: nowMs - 7 * 3600 * 1000, isStale: false, refreshFailed: false },
        })
      )
    );
    const resOldFetch = extractQuotaSnapshot({
      quotaHistoryPath: historyPath,
      allowedAccounts: ['family.ultra@gmail.com'],
      nowMs,
    });
    assert.equal('rate_estimate' in resOldFetch.snapshot.pools[0], false);

    // 5. Corrupt JSON
    fs.writeFileSync(cliStatusPath, '{not valid json');
    const resCorrupt = extractQuotaSnapshot({
      quotaHistoryPath: historyPath,
      allowedAccounts: ['family.ultra@gmail.com'],
      nowMs,
    });
    assert.equal(resCorrupt.snapshot.pools.length, 2);
    assert.equal('rate_estimate' in resCorrupt.snapshot.pools[0], false);

    // 6. Partial calibration & bounds check: Gemini has only weekly calibrated; Claude & GPT uncalibrated
    fs.writeFileSync(
      cliStatusPath,
      JSON.stringify(
        makeCliStatusSnapshotFixture(nowMs, {
          pools: [
            {
              poolKey: 'Gemini',
              poolLabel: 'Gemini',
              rateEstimate: {
                eqFull5hUsd: 600,
                eqFullWeeklyUsd: 2400,
                rate5hPctPerUsd: 0.1667,
                rateWeeklyPctPerUsd: 0.0417,
                samples5h: 2,
                samplesWeekly: 36,
                source5h: 'default',
                sourceWeekly: 'calibrated',
              },
            },
            {
              poolKey: 'Claude & GPT',
              poolLabel: 'Claude & GPT',
              rateEstimate: {
                eqFull5hUsd: 0.5, // below [1, 1000000]
                eqFullWeeklyUsd: 2000000, // above [1, 1000000]
                samples5h: 10,
                samplesWeekly: 10,
                source5h: 'calibrated',
                sourceWeekly: 'calibrated',
              },
            },
          ],
        })
      )
    );
    const resPartial = extractQuotaSnapshot({
      quotaHistoryPath: historyPath,
      allowedAccounts: ['family.ultra@gmail.com'],
      nowMs,
    });
    const gemini = resPartial.snapshot.pools.find((p) => p.pool_key === 'gemini');
    const claude = resPartial.snapshot.pools.find((p) => p.pool_key === 'claude_gpt');
    assert.deepEqual(gemini.rate_estimate, {
      eq_full_5h_usd: null,
      eq_full_weekly_usd: 2400,
      rate_5h_pct_per_usd: null,
      rate_weekly_pct_per_usd: 0.0417,
      samples_5h: null,
      samples_weekly: 36,
      source_5h: null,
      source_weekly: 'calibrated',
    });
    assert.equal('rate_estimate' in claude, false);

    // Direct helper check: samples >= 5 qualifies even if source !== 'calibrated'
    const bySamples = normalizeRateEstimate({
      eqFull5hUsd: 300,
      rate5hPctPerUsd: 0.3333,
      samples5h: 5,
      source5h: 'estimated',
      eqFullWeeklyUsd: null,
      samplesWeekly: 0,
      sourceWeekly: 'none',
    });
    assert.equal(bySamples.eq_full_5h_usd, 300);
    assert.equal(bySamples.samples_5h, 5);
    assert.equal(bySamples.source_5h, 'estimated');
    assert.equal(bySamples.eq_full_weekly_usd, null);

    // Direct helper check: empty map when path is null
    assert.equal(extractCliStatusRateEstimates({ cliStatusSnapshotPath: null, nowMs }).size, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extractSqliteUsage learns modelKey -> responseModel for compaction steps with empty responseModel', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-learn-model-'));
  try {
    const dbPath = path.join(tmpDir, 'trajectory_store.sqlite');
    const tBase = Date.parse('2026-12-12T12:00:00Z'); // 2026-12-12 20:00 UTC+8

    createFixtureSqlite(dbPath, {
      conversations: [
        { cascadeId: 'conv-neon', updatedAtMs: tBase + 60000, meta: { accountName: 'family@gmail.com' } },
      ],
      steps: [
        // Older normal step (even outside effectiveMinMs window!) teaches M532 -> gemini-4-neon
        {
          cascadeId: 'conv-neon',
          pos: 0,
          tuple: makeTuple({
            createdAtMs: tBase - 7200000,
            flags: STEP_FLAGS.COMPLETE,
            modelKey: 'MODEL_PLACEHOLDER_M532',
            responseModel: 'gemini-4-neon',
            apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
            displayName: 'Gemini 4 Neon (High)',
          }),
        },
        // Compaction step inside window with empty responseModel -> should inherit gemini-4-neon
        {
          cascadeId: 'conv-neon',
          pos: 1,
          tuple: makeTuple({
            createdAtMs: tBase + 10000,
            flags: STEP_FLAGS.COMPACTION | STEP_FLAGS.COMPLETE,
            modelKey: 'MODEL_PLACEHOLDER_M532',
            responseModel: '',
            apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
            displayName: '',
            inputTokens: 20000,
            cacheReadTokens: 480000,
            outputTokens: 1000,
            thinkingTokens: 0,
          }),
        },
        // Hostile/PII-looking responseModel must NOT be learned
        {
          cascadeId: 'conv-neon',
          pos: 2,
          tuple: makeTuple({
            createdAtMs: tBase - 3600000,
            flags: STEP_FLAGS.COMPLETE,
            modelKey: 'MODEL_PLACEHOLDER_BAD',
            responseModel: 'leak@gmail.com',
            apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
          }),
        },
        {
          cascadeId: 'conv-neon',
          pos: 3,
          tuple: makeTuple({
            createdAtMs: tBase + 20000,
            flags: STEP_FLAGS.COMPACTION | STEP_FLAGS.COMPLETE,
            modelKey: 'MODEL_PLACEHOLDER_BAD',
            responseModel: '',
            apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
          }),
        },
      ],
    });

    const extracted = extractSqliteUsage({
      dbPath,
      allowedAccounts: ['family@gmail.com'],
      effectiveMinMs: tBase,
    });

    assert.equal(extracted.status, 'ok');
    assert.equal(extracted.steps.length, 2);
    assert.equal(extracted.steps[0].modelKey, 'MODEL_PLACEHOLDER_M532');
    assert.equal(extracted.steps[0].responseModel, 'gemini-4-neon');
    assert.equal(extracted.steps[1].modelKey, 'MODEL_PLACEHOLDER_BAD');
    assert.equal(extracted.steps[1].responseModel, null);

    // Verify compaction step prices cleanly with unpriced_calls = 0 and passes assertNoPiiLeak
    const catalog = createPricingCatalogFromObject({
      pricing: {
        'gemini-4-neon': { input: 3, cache: 0.15, output: 15, short: 'neon-4', family: 'Gemini' },
      },
      placeholders: {},
    });
    const hourly = aggregateStepsToHourly([extracted.steps[0]], catalog, { effectiveMinMs: tBase });
    const payload = buildIngestPayload({
      hourly,
      device: {
        device_id: 'win-test001',
        device_label: 'Test-PC',
        os: 'win32',
        is_ephemeral: false,
        account_mode: 'verified_account',
        collector_version: '1.3.0',
        usage_monitor_version: '1.6.2',
        last_sync_status: 'ok',
      },
      syncWindow: { from_bucket_ms: tBase, to_bucket_ms: tBase + 3600000 },
    });
    assertNoPiiLeak(payload);
    assert.equal(payload.hourly.length, 1);
    assert.equal(payload.hourly[0].totals.unpriced_calls, 0);
    assert.equal(payload.hourly[0].models[0].model_id, 'gemini-4-neon');
    assert.equal(payload.hourly[0].models[0].pool_key, 'gemini');
    assert.ok(payload.hourly[0].totals.cost_usd > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('normalizeRateEstimate & extractQuotaSnapshot extract multi-model multipliers (Carbon=3, Neon=1) and lock pool capacity to 1x Neon ($600/$2400) ignoring top-level $200/$800', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-multi-model-re-'));
  try {
    const nowMs = Date.parse('2026-12-14T12:00:00Z');
    const historyPath = path.join(tmpDir, 'account_quota_history.json');
    const cliStatusPath = path.join(tmpDir, 'cli-status-snapshot.json');

    fs.writeFileSync(
      historyPath,
      JSON.stringify(
        makeQuotaHistoryFixture(nowMs, {
          familyUpdatedAtMs: nowMs - 20000,
          personalUpdatedAtMs: nowMs - 3600000,
        })
      )
    );

    fs.writeFileSync(
      cliStatusPath,
      JSON.stringify(
        makeCliStatusSnapshotFixture(nowMs, {
          pools: [
            {
              poolKey: 'Gemini',
              poolLabel: 'Gemini',
              family: 'Gemini',
              remainingPct: 98.9,
              weeklyRemainingPct: 84.4,
              rateEstimate: {
                // Top-level jumped to Carbon's $200/$800 because Carbon was used last!
                eqFull5hUsd: 200,
                eqFullWeeklyUsd: 800,
                rate5hPctPerUsd: 0.5,
                rateWeeklyPctPerUsd: 0.125,
                samples5h: 40,
                samplesWeekly: 40,
                source5h: 'calibrated',
                sourceWeekly: 'calibrated',
                models: [
                  {
                    model: 'Gemini 4 Carbon (High)',
                    multiplier: 3,
                    samples: 40,
                    eqFull5hUsd: 200,
                    eqFullWeeklyUsd: 800,
                    email: 'leak@gmail.com',
                  },
                  {
                    model: 'Gemini 4 Carbon',
                    multiplier: 3.04,
                    samples: 12,
                    eqFull5hUsd: 197,
                    eqFullWeeklyUsd: 789,
                  },
                  {
                    model: 'Gemini 4 Neon',
                    multiplier: 1,
                    samples: 36,
                    eqFull5hUsd: 600,
                    eqFullWeeklyUsd: 2400,
                    rate5hPctPerUsd: 0.1667,
                    rateWeeklyPctPerUsd: 0.0417,
                  },
                  {
                    model: 'Gemini 4 Hydrogen',
                    multiplier: 1.03,
                    samples: 10,
                    eqFull5hUsd: 580,
                    eqFullWeeklyUsd: 2300,
                  },
                  {
                    // Insufficient samples (< 5): omitted from model_multipliers & 1x capacity
                    model: 'Orchestrator (Carbon)',
                    multiplier: 2.5,
                    samples: 3,
                    eqFull5hUsd: 240,
                    eqFullWeeklyUsd: 960,
                  },
                ],
              },
            },
          ],
        })
      )
    );

    const extracted = extractQuotaSnapshot({
      quotaHistoryPath: historyPath,
      allowedAccounts: ['family.ultra@gmail.com'],
      nowMs,
    });

    const gemini = extracted.snapshot.pools.find((p) => p.pool_key === 'gemini');
    assert.ok(gemini?.rate_estimate, 'Expected gemini rate_estimate to be attached');
    // Pool capacity MUST lock onto Neon (1x, highest samples=36) -> $600/$2400, NOT top-level $200/$800!
    assert.equal(gemini.rate_estimate.eq_full_5h_usd, 600);
    assert.equal(gemini.rate_estimate.eq_full_weekly_usd, 2400);
    assert.equal(gemini.rate_estimate.samples_5h, 36);
    assert.equal(gemini.rate_estimate.samples_weekly, 36);
    assert.equal(gemini.rate_estimate.source_5h, 'calibrated');
    assert.equal(gemini.rate_estimate.source_weekly, 'calibrated');
    assert.equal('models' in gemini.rate_estimate, false);

    // model_multipliers deduplicates same series_key keeping highest samples (Carbon 40 > 12), sorted by series_key
    assert.deepEqual(gemini.rate_estimate.model_multipliers, [
      {
        series_key: 'gemini-4-carbon',
        model_label: 'Gemini 4 Carbon (High)',
        multiplier: 3,
        samples: 40,
      },
      {
        series_key: 'gemini-4-hydrogen',
        model_label: 'Gemini 4 Hydrogen',
        multiplier: 1.03,
        samples: 10,
      },
      {
        series_key: 'gemini-4-neon',
        model_label: 'Gemini 4 Neon',
        multiplier: 1,
        samples: 36,
      },
    ]);

    const payload = buildIngestPayload({
      device: {
        device_id: 'win-multi01',
        device_label: 'Win-Multi',
        os: 'win32',
        is_ephemeral: false,
        account_mode: 'verified_account',
        collector_version: '1.4.0',
        usage_monitor_version: '1.6.2',
        sync_status: 'ok',
        sync_note: null,
      },
      syncWindow: { from_bucket_ms: nowMs - 3600000, to_bucket_ms: nowMs },
      hourly: [],
      quotaSnapshot: extracted.snapshot,
      sentAtMs: nowMs,
    });

    assert.deepEqual(
      payload.quota_snapshot.pools[0].rate_estimate.model_multipliers,
      gemini.rate_estimate.model_multipliers
    );
    assert.equal(
      assertNoPiiLeak(payload, {
        forbiddenEmails: ['family.ultra@gmail.com', 'personal.pro@gmail.com', 'leak@gmail.com'],
      }),
      true
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('normalizeRateEstimate suppresses both model_multipliers and top-level $200/$800 on single-model Carbon machine (multiplier: null)', () => {
  const singleModelCarbon = normalizeRateEstimate({
    eqFull5hUsd: 200,
    eqFullWeeklyUsd: 800,
    rate5hPctPerUsd: 0.5,
    rateWeeklyPctPerUsd: 0.125,
    samples5h: 40,
    samplesWeekly: 40,
    source5h: 'calibrated',
    sourceWeekly: 'calibrated',
    models: [
      {
        model: 'Gemini 4 Carbon',
        multiplier: null,
        samples: 40,
        eqFull5hUsd: 200,
        eqFullWeeklyUsd: 800,
      },
    ],
  });
  assert.equal(singleModelCarbon, null);

  // Boolean multiplier=true must NOT be coerced to 1x!
  const boolMultiplier = normalizeRateEstimate({
    eqFull5hUsd: 200,
    eqFullWeeklyUsd: 800,
    samples5h: 40,
    samplesWeekly: 40,
    source5h: 'calibrated',
    sourceWeekly: 'calibrated',
    models: [
      { model: 'Gemini 4 Carbon', multiplier: true, samples: 40, eqFull5hUsd: 200, eqFullWeeklyUsd: 800 },
      { model: 'Gemini 4 Neon', multiplier: '', samples: 40, eqFull5hUsd: 600, eqFullWeeklyUsd: 2400 },
    ],
  });
  assert.equal(boolMultiplier, null);

  // Multi-model where >=2 models have valid multiplier, but 1x row has <5 samples -> emits multipliers ONLY (eq_full_* = null)
  const multipliersOnly = normalizeRateEstimate({
    eqFull5hUsd: 200,
    eqFullWeeklyUsd: 800,
    samples5h: 40,
    samplesWeekly: 40,
    source5h: 'calibrated',
    sourceWeekly: 'calibrated',
    models: [
      { model: 'Gemini 4 Carbon', multiplier: 3, samples: 40, eqFull5hUsd: 200, eqFullWeeklyUsd: 800 },
      { model: 'Gemini 4 Neon', multiplier: 1, samples: 2, eqFull5hUsd: 600, eqFullWeeklyUsd: 2400 },
    ],
  });
  assert.deepEqual(multipliersOnly, {
    eq_full_5h_usd: null,
    eq_full_weekly_usd: null,
    rate_5h_pct_per_usd: null,
    rate_weekly_pct_per_usd: null,
    samples_5h: null,
    samples_weekly: null,
    source_5h: null,
    source_weekly: null,
    model_multipliers: [
      {
        series_key: 'gemini-4-carbon',
        model_label: 'Gemini 4 Carbon',
        multiplier: 3,
        samples: 40,
      },
    ],
  });
});

test('compactRecentPoints preserves post-jump follow-up and sharp snap-back points without starving spacing or exceeding 48 points', () => {
  const nowMs = Date.parse('2026-12-15T08:00:00Z');

  // 1. Single-frame 10s spike (61.8 -> 100 -> 61.8) buried inside >48 points in 24h
  const singleSpikePoints = [];
  const tStart = nowMs - 10 * 3600 * 1000;
  for (let i = 0; i < 60; i += 1) {
    const ts = tStart + i * 5 * 60 * 1000;
    singleSpikePoints.push([ts, 80, Number((63 - i * 0.02).toFixed(2))]);
  }
  const preSpikeTs = tStart + 30 * 5 * 60 * 1000; // index 30 -> 62.4
  const spikeTs = preSpikeTs + 10000;
  const recoverTs = preSpikeTs + 20000;
  singleSpikePoints[30] = [preSpikeTs, 70, 61.8];
  singleSpikePoints.splice(31, 0, [spikeTs, 100, 100], [recoverTs, 70, 61.8]);

  const compactedSingle = compactRecentPoints(singleSpikePoints, nowMs, 48);
  assert.ok(compactedSingle.length <= 48);
  assert.ok(compactedSingle.some((pt) => pt[0] === preSpikeTs && pt[2] === 61.8), 'Pre-spike point must be kept');
  assert.ok(compactedSingle.some((pt) => pt[0] === spikeTs && pt[2] === 100), 'Spike point must be kept');
  assert.ok(
    compactedSingle.some((pt) => pt[0] === recoverTs && pt[2] === 61.8),
    'Immediate post-jump recovery point must be kept'
  );

  // 2. Multi-frame spike (61.8 -> 100 -> 100 -> 61.8) inside >48 points: keeps i-1, i, i+1, and sharp downward snap-back
  const multiSpikePoints = singleSpikePoints.slice();
  const spikeTs2 = preSpikeTs + 15000;
  multiSpikePoints.splice(32, 0, [spikeTs2, 100, 100]);
  const compactedMulti = compactRecentPoints(multiSpikePoints, nowMs, 48);
  assert.ok(compactedMulti.length <= 48);
  assert.ok(compactedMulti.some((pt) => pt[0] === spikeTs && pt[2] === 100));
  assert.ok(compactedMulti.some((pt) => pt[0] === spikeTs2 && pt[2] === 100));
  assert.ok(
    compactedMulti.some((pt) => pt[0] === recoverTs && pt[2] === 61.8),
    'Sharp downward snap-back after multi-frame spike must be kept'
  );

  // 3. Noisy oscillating stream (>20 jumps + drops) must stay <= 48 points and preserve spaced non-jump points
  const noisyPoints = [];
  for (let i = 0; i < 120; i += 1) {
    const ts = nowMs - (119 - i) * 10 * 60 * 1000;
    let wk = 50;
    if (i >= 60 && i % 2 === 1) {
      wk = 100; // 30 upward jumps + 29 sharp downward drops in the second half
    } else if (i < 60) {
      wk = 80 - i * 0.1; // calm first half
    }
    noisyPoints.push([ts, 50, Number(wk.toFixed(2))]);
  }
  const compactedNoisy = compactRecentPoints(noisyPoints, nowMs, 48);
  assert.ok(compactedNoisy.length <= 48, `Expected <= 48 points, got ${compactedNoisy.length}`);
  assert.equal(compactedNoisy[0][0], noisyPoints[0][0]);
  assert.equal(compactedNoisy[compactedNoisy.length - 1][0], noisyPoints[noisyPoints.length - 1][0]);

  // Verify the calm first half was not completely starved even when jumpCount > 24
  const calmFirstHalf = compactedNoisy.filter((pt) => pt[0] < noisyPoints[60][0]);
  assert.ok(calmFirstHalf.length >= 1, 'Calm region should retain at least endpoint/spacing points');

  // 4. Moderate oscillation (16 jumps + 16 drops) reserves >= 8 slots for normal spacing
  const moderateNoisy = [];
  for (let i = 0; i < 120; i += 1) {
    const ts = nowMs - (119 - i) * 10 * 60 * 1000;
    const wk = i >= 80 && i < 112 && i % 2 === 1 ? 100 : 60;
    moderateNoisy.push([ts, 50, wk]);
  }
  const compactedModerate = compactRecentPoints(moderateNoisy, nowMs, 48);
  assert.ok(compactedModerate.length <= 48);
  const calmModeratePts = compactedModerate.filter((pt) => pt[0] < moderateNoisy[80][0]);
  assert.ok(
    calmModeratePts.length >= 5,
    `Expected calm half to retain uniform spacing points, got ${calmModeratePts.length}`
  );
});
