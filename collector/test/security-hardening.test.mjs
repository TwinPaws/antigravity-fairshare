import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { runCollectOnce } from '../bin/agy-family-collect.mjs';
import { runDoctor } from '../bin/agy-family-doctor.mjs';
import {
  aggregateStepsToHourly,
  assertNoPiiLeak,
  buildIngestPayload,
} from '../lib/aggregator.mjs';
import { isInsecureEndpoint, resolveConfig } from '../lib/config.mjs';
import { createPricingCatalogFromObject, priceStep } from '../lib/pricing.mjs';
import {
  collectUsageAndQuota,
  copySqliteSnapshotToTemp,
  extractQuotaSnapshot,
  readSchemaVersion,
} from '../lib/usage-adapter.mjs';

test('FIX-04: extractQuotaSnapshot drops rate_estimate on switch-back, non-allowed activeConversation.email, and per-pool pct mismatch', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fix04-'));
  try {
    const nowMs = Date.parse('2026-12-12T10:00:00Z');
    const historyPath = path.join(tmpDir, 'account_quota_history.json');
    const cliStatusPath = path.join(tmpDir, 'cli-status-snapshot.json');

    const writeHistory = ({ familyUpdatedAtMs, personalUpdatedAtMs }) => {
      const accounts = {
        'family.ultra@gmail.com': {
          updatedAtMs: familyUpdatedAtMs,
          latestSnapshot: {
            fetchedAt: familyUpdatedAtMs,
            tierId: 'ultra_20x',
            tierName: 'Google AI Ultra',
            tierMultiplier: 20,
            planName: 'Google AI Ultra',
            pools: [
              { poolKey: 'gemini', poolLabel: 'Gemini', remainingPct: 90, weeklyRemainingPct: 80 },
              { poolKey: 'claude-gpt', poolLabel: 'Claude & GPT', remainingPct: 70, weeklyRemainingPct: 60 },
            ],
          },
          pools: {},
        },
      };
      if (personalUpdatedAtMs != null) {
        accounts['personal.pro@gmail.com'] = {
          updatedAtMs: personalUpdatedAtMs,
          latestSnapshot: {
            fetchedAt: personalUpdatedAtMs,
            pools: [{ poolKey: 'gemini', poolLabel: 'Gemini', remainingPct: 20, weeklyRemainingPct: 20 }],
          },
          pools: {},
        };
      }
      fs.writeFileSync(historyPath, JSON.stringify({ schemaVersion: 1, accounts }));
    };

    const makeRate = (e5, ew) => ({
      eqFull5hUsd: e5,
      eqFullWeeklyUsd: ew,
      rate5hPctPerUsd: 1,
      rateWeeklyPctPerUsd: 0.5,
      samples5h: 15,
      samplesWeekly: 15,
      source5h: 'calibrated',
      sourceWeekly: 'calibrated',
    });

    // (a) Switch-back case: non-allowed at now-5m, family at now-1m, cli fetched at now-6m -> NO rate_estimate
    writeHistory({
      familyUpdatedAtMs: nowMs - 60_000,
      personalUpdatedAtMs: nowMs - 5 * 60_000,
    });
    fs.writeFileSync(
      cliStatusPath,
      JSON.stringify({
        activeConversation: { email: 'family.ultra@gmail.com' },
        quotas: {
          meta: { fetchedAtMs: nowMs - 6 * 60_000, isStale: false, refreshFailed: false },
          pools: [
            { poolKey: 'Gemini', remainingPct: 90, weeklyRemainingPct: 80, rateEstimate: makeRate(600, 2400) },
          ],
        },
      })
    );
    const resSwitchBack = extractQuotaSnapshot({
      quotaHistoryPath: historyPath,
      cliStatusSnapshotPath: cliStatusPath,
      allowedAccounts: ['family.ultra@gmail.com'],
      nowMs,
    });
    for (const p of resSwitchBack.snapshot.pools) {
      assert.equal('rate_estimate' in p, false);
    }

    // (b) Non-allowed activeConversation.email -> NO rate_estimate
    writeHistory({
      familyUpdatedAtMs: nowMs - 30_000,
      personalUpdatedAtMs: nowMs - 3600_000,
    });
    fs.writeFileSync(
      cliStatusPath,
      JSON.stringify({
        activeConversation: { email: 'other.personal@gmail.com' },
        quotas: {
          meta: { fetchedAtMs: nowMs - 20_000, isStale: false, refreshFailed: false },
          pools: [
            { poolKey: 'Gemini', remainingPct: 90, weeklyRemainingPct: 80, rateEstimate: makeRate(600, 2400) },
            { poolKey: 'Claude & GPT', remainingPct: 70, weeklyRemainingPct: 60, rateEstimate: makeRate(24.6, 49.1) },
          ],
        },
      })
    );
    const resNonAllowedEmail = extractQuotaSnapshot({
      quotaHistoryPath: historyPath,
      cliStatusSnapshotPath: cliStatusPath,
      allowedAccounts: ['family.ultra@gmail.com'],
      nowMs,
    });
    for (const p of resNonAllowedEmail.snapshot.pools) {
      assert.equal('rate_estimate' in p, false);
    }

    // (c) Per-pool percentage mismatch (> 2 points): Gemini mismatches (50 vs 90) -> dropped; Claude matches (71 vs 70, 59 vs 60) -> kept
    fs.writeFileSync(
      cliStatusPath,
      JSON.stringify({
        activeConversation: { email: 'family.ultra@gmail.com' },
        quotas: {
          meta: { fetchedAtMs: nowMs - 20_000, isStale: false, refreshFailed: false },
          pools: [
            { poolKey: 'Gemini', remainingPct: 50, weeklyRemainingPct: 80, rateEstimate: makeRate(100, 400) },
            { poolKey: 'Claude & GPT', remainingPct: 71, weeklyRemainingPct: 59, rateEstimate: makeRate(24.6, 49.1) },
          ],
        },
      })
    );
    const resPctMismatch = extractQuotaSnapshot({
      quotaHistoryPath: historyPath,
      cliStatusSnapshotPath: cliStatusPath,
      allowedAccounts: ['family.ultra@gmail.com'],
      nowMs,
    });
    const gem = resPctMismatch.snapshot.pools.find((p) => p.pool_key === 'gemini');
    const claude = resPctMismatch.snapshot.pools.find((p) => p.pool_key === 'claude_gpt');
    assert.equal('rate_estimate' in gem, false);
    assert.equal(claude.rate_estimate.eq_full_weekly_usd, 49.1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FIX-05: readSchemaVersion rethrows transient lock error, copySqliteSnapshotToTemp cleans up on error and skips -shm', () => {
  // (a) Mock db whose prepare throws database is locked -> readSchemaVersion throws
  const lockedErr = new Error('database is locked');
  lockedErr.code = 'ERR_SQLITE_ERROR';
  const mockDb = {
    prepare() {
      throw lockedErr;
    },
  };
  assert.throws(() => readSchemaVersion(mockDb), /database is locked/);

  // Non-transient error still returns null
  const mockNonTransientDb = {
    prepare() {
      throw new Error('no such table: ledger_meta');
    },
  };
  assert.equal(readSchemaVersion(mockNonTransientDb), null);

  // (b) dbPath pointing at a directory -> throws AND leaves no leftover agy-family-db-* dir in tmpdir
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fix05-'));
  try {
    const beforeSet = new Set(
      fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('agy-family-db-'))
    );
    assert.throws(() => copySqliteSnapshotToTemp(tmpDir));
    const afterList = fs
      .readdirSync(os.tmpdir())
      .filter((n) => n.startsWith('agy-family-db-') && !beforeSet.has(n));
    assert.equal(afterList.length, 0);

    // (c) Snapshot directory copies -wal but NOT -shm
    const dbPath = path.join(tmpDir, 'trajectory_store.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY);');
    db.close();
    fs.writeFileSync(`${dbPath}-wal`, Buffer.from('dummy-wal'));
    fs.writeFileSync(`${dbPath}-shm`, Buffer.from('dummy-shm'));

    const snap = copySqliteSnapshotToTemp(dbPath);
    try {
      assert.equal(fs.existsSync(snap.snapshotDbPath), true);
      assert.equal(fs.existsSync(`${snap.snapshotDbPath}-wal`), true);
      assert.equal(fs.existsSync(`${snap.snapshotDbPath}-shm`), false);
    } finally {
      fs.rmSync(snap.tmpDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FIX-06: assertNoPiiLeak catches expanded local paths and token/homedir while avoiding false positives', () => {
  const mustThrow = [
    { device: { sync_note: '/users/alice/m.gguf' } },
    { device: { sync_note: 'c:/users/a/x' } },
    { device: { sync_note: 'file:///Users/a' } },
    { device: { sync_note: '\\\\srv\\share\\a' } },
    { device: { sync_note: '(C:\\Users\\a)' } },
    { device: { sync_note: '~/secret.txt' } },
  ];
  for (const sample of mustThrow) {
    assert.throws(
      () => assertNoPiiLeak(sample),
      (err) => err.code === 'PII_VIOLATION',
      `Expected PII_VIOLATION for ${JSON.stringify(sample)}`
    );
  }

  const mustAllow = {
    device: {
      device_label: 'Office-Win',
      sync_note: 'https://example.com/a',
    },
    hourly: [
      {
        models: [
          { model_id: 'gemini-2.5-pro', model_short: 'gemini-2.5-pro' },
          { model_id: 'claude-sonnet-4/thinking', model_short: 'sonnet' },
        ],
      },
    ],
  };
  assert.equal(assertNoPiiLeak(mustAllow), true);

  // Token in payload throws via forbiddenStrings
  const fakeToken = 'agy_mem_supersecret123456';
  assert.throws(
    () =>
      assertNoPiiLeak(
        { device: { sync_note: `leaked ${fakeToken}` } },
        { forbiddenStrings: [fakeToken] }
      ),
    (err) => err.code === 'PII_VIOLATION'
  );
});

test('FIX-07: collector clamps deviceLabel, model_id, model_short, usage_monitor_version, observed_at_ms and rejects Shape-2 undated cli-fallback', () => {
  // (a) deviceLabel '   ' -> falls back to default label
  const cfg = resolveConfig({
    argv: ['--device-label', '   '],
    platform: 'win32',
    env: {},
  });
  assert.equal(cfg.deviceLabel, 'Windows-PC');

  // (b) 200-char model id -> clamped to 128 chars; placeholder modelId trimmed; whitespace model_short -> 'unknown'
  const catalog = createPricingCatalogFromObject({
    pricing: {
      'claude-sonnet-4-6': { short: '   ', family: 'claude', input: 3, cache: 0.3, output: 15 },
    },
    placeholders: {
      ' MODEL_PLACEHOLDER_X ': { modelId: '  claude-sonnet-4-6  ' },
    },
  });
  const longModel = `custom-${'a'.repeat(200)}`;
  const pricedLong = priceStep(
    { modelKey: longModel, inputTokens: 100, outputTokens: 50, billingMs: 1796882400000 },
    catalog
  );
  assert.equal(pricedLong.modelId.length, 128);
  assert.ok(pricedLong.modelShort.length <= 64 && pricedLong.modelShort.length > 0);

  const pricedPlaceholder = priceStep(
    { modelKey: 'MODEL_PLACEHOLDER_X', inputTokens: 100, outputTokens: 50, billingMs: 1796882400000 },
    catalog
  );
  assert.equal(pricedPlaceholder.modelId, 'claude-sonnet-4-6');
  assert.equal(pricedPlaceholder.modelShort, 'claude-sonnet-4-6');

  // Direct buildIngestPayload clamp check
  const payload = buildIngestPayload({
    device: {
      device_id: 'win-clamp01',
      device_label: '   ',
      os: 'win32',
      is_ephemeral: false,
      account_mode: 'verified_account',
      collector_version: '1.3.0',
      usage_monitor_version: 'v'.repeat(90),
      sync_status: 'ok',
      sync_note: null,
    },
    syncWindow: { from_bucket_ms: 1796832000000, to_bucket_ms: 1796832000000 },
    hourly: [
      {
        bucket_hour: '2026-12-10 00:00',
        bucket_start_ms: 1796832000000,
        report_date: '2026-12-10',
        totals: {
          calls: 1,
          sessions: 1,
          input_tokens: 10,
          cache_read_tokens: 0,
          output_tokens: 10,
          thinking_tokens: 0,
          total_tokens: 20,
          cost_usd: 0,
          saved_cost_usd: 0,
          unpriced_calls: 1,
        },
        models: [
          {
            model_id: `  ${'m'.repeat(200)}  `,
            model_short: '   ',
            pool_key: 'other',
            calls: 1,
            input_tokens: 10,
            cache_read_tokens: 0,
            output_tokens: 10,
            thinking_tokens: 0,
            total_tokens: 20,
            cost_usd: 0,
            saved_cost_usd: 0,
            unpriced_calls: 1,
          },
        ],
      },
    ],
    quotaSnapshot: { observed_at_ms: -5000, is_stale: true, pools: [] },
    sentAtMs: 1796832000000,
  });
  assert.equal(payload.device.usage_monitor_version.length, 64);
  assert.equal(payload.hourly[0].models[0].model_id.length, 128);
  assert.equal(payload.hourly[0].models[0].model_short, 'unknown');
  assert.equal(payload.quota_snapshot.observed_at_ms, 0);

  // (c) Shape-2 undated cumulative models/byModel -> 0 steps + syncNote mentioning undated/unsupported
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fix07-'));
  try {
    const nowMs = Date.parse('2026-12-10T10:00:00Z');
    const shape2Models = collectUsageAndQuota({
      source: 'cli-fallback',
      dbPath: path.join(tmpDir, 'none.sqlite'),
      quotaHistoryPath: path.join(tmpDir, 'none.json'),
      pluginDir: tmpDir,
      allowedAccounts: ['family@gmail.com'],
      effectiveMinMs: Date.parse('2026-12-10T00:00:00+08:00'),
      nowMs,
      cliRunner: () =>
        JSON.stringify({
          models: [
            { modelId: 'claude-sonnet-4-6', calls: 100, inputTokens: 500000, outputTokens: 100000 },
          ],
        }),
    });
    assert.equal(shape2Models.usage.steps.length, 0);
    assert.match(shape2Models.usage.syncNote, /undated/i);

    const shape2ByModel = collectUsageAndQuota({
      source: 'cli-fallback',
      dbPath: path.join(tmpDir, 'none.sqlite'),
      quotaHistoryPath: path.join(tmpDir, 'none.json'),
      pluginDir: tmpDir,
      allowedAccounts: ['family@gmail.com'],
      effectiveMinMs: Date.parse('2026-12-10T00:00:00+08:00'),
      nowMs,
      cliRunner: () =>
        JSON.stringify({
          byModel: {
            'claude-sonnet-4-6': { calls: 50, inputTokens: 20000, outputTokens: 5000 },
          },
        }),
    });
    assert.equal(shape2ByModel.usage.steps.length, 0);
    assert.match(shape2ByModel.usage.syncNote, /undated/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FIX-08 (Collector): config & doctor flag non-loopback http:// endpoint with insecure_endpoint warning, allow loopback & https', async () => {
  assert.equal(isInsecureEndpoint('http://quota.example.org'), true);
  assert.equal(isInsecureEndpoint('http://127.0.0.1:8787'), false);
  assert.equal(isInsecureEndpoint('http://localhost:8787'), false);
  assert.equal(isInsecureEndpoint('http://[::1]:8787'), false);
  assert.equal(isInsecureEndpoint('https://quota.example.org'), false);

  const cfgInsecure = resolveConfig({
    argv: ['--endpoint', 'http://quota.example.org'],
    env: {},
  });
  assert.equal(cfgInsecure.insecureEndpoint, true);
  assert.ok(cfgInsecure.warnings.includes('insecure_endpoint'));

  const cfgLoopback = resolveConfig({
    argv: ['--endpoint', 'http://127.0.0.1:8787'],
    env: {},
  });
  assert.equal(cfgLoopback.insecureEndpoint, false);
  assert.deepEqual(cfgLoopback.warnings, []);

  // Doctor check
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fix08-'));
  try {
    const docInsecure = await runDoctor({
      argv: ['--endpoint', 'http://quota.example.org', '--offline', '--accounts', 'a@example.com', '--token', 'agy_mem_test123'],
      env: {},
      homedir: tmpDir,
      collectorRoot: tmpDir,
    });
    const warnCheck = docInsecure.checks.find((c) => c.id === 'insecure_endpoint');
    assert.ok(warnCheck, 'doctor must emit insecure_endpoint check for http://quota.example.org');
    assert.equal(warnCheck.status, 'warn');

    const docLoopback = await runDoctor({
      argv: ['--endpoint', 'http://127.0.0.1:8787', '--offline', '--accounts', 'a@example.com', '--token', 'agy_mem_test123'],
      env: {},
      homedir: tmpDir,
      collectorRoot: tmpDir,
    });
    assert.equal(
      docLoopback.checks.find((c) => c.id === 'insecure_endpoint'),
      undefined,
      'doctor must NOT warn on http://127.0.0.1:8787'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Round-4.5 Bypass 4A & 4B: ±2% guard runs on pools[].points without latestSnapshot and catches activeConversation.accountName', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-r45-4ab-'));
  try {
    const nowMs = Date.parse('2026-12-12T10:00:00Z');
    const historyPath = path.join(tmpDir, 'account_quota_history.json');
    const cliStatusPath = path.join(tmpDir, 'cli-status-snapshot.json');

    // Bypass 4A: bestAcct has pools[].points ONLY (no latestSnapshot) with 95/90, while cli-status has 20/20
    fs.writeFileSync(
      historyPath,
      JSON.stringify({
        schemaVersion: 1,
        accounts: {
          'family.ultra@gmail.com': {
            updatedAtMs: nowMs - 30_000,
            pools: {
              Gemini: { label: 'Gemini', points: [[nowMs - 30_000, 95, 90]] },
            },
          },
        },
      })
    );
    fs.writeFileSync(
      cliStatusPath,
      JSON.stringify({
        activeConversation: { email: 'family.ultra@gmail.com' },
        quotas: {
          meta: { fetchedAtMs: nowMs - 20_000, isStale: false, refreshFailed: false },
          pools: [
            {
              poolKey: 'Gemini',
              remainingPct: 20,
              weeklyRemainingPct: 20,
              rateEstimate: {
                eqFull5hUsd: 30,
                eqFullWeeklyUsd: 120,
                samples5h: 15,
                samplesWeekly: 15,
                source5h: 'calibrated',
                sourceWeekly: 'calibrated',
              },
            },
          ],
        },
      })
    );

    const res4A = extractQuotaSnapshot({
      quotaHistoryPath: historyPath,
      cliStatusSnapshotPath: cliStatusPath,
      allowedAccounts: ['family.ultra@gmail.com'],
      nowMs,
    });
    assert.equal('rate_estimate' in res4A.snapshot.pools[0], false);

    // Bypass 4B: activeConversation uses accountName instead of email (non-allowed personal account)
    fs.writeFileSync(
      cliStatusPath,
      JSON.stringify({
        activeConversation: { accountName: 'personal@gmail.com' },
        quotas: {
          meta: { fetchedAtMs: nowMs - 20_000, isStale: false, refreshFailed: false },
          pools: [
            {
              poolKey: 'Gemini',
              remainingPct: 95,
              weeklyRemainingPct: 90,
              rateEstimate: {
                eqFull5hUsd: 30,
                eqFullWeeklyUsd: 120,
                samples5h: 15,
                samplesWeekly: 15,
                source5h: 'calibrated',
                sourceWeekly: 'calibrated',
              },
            },
          ],
        },
      })
    );
    const res4B = extractQuotaSnapshot({
      quotaHistoryPath: historyPath,
      cliStatusSnapshotPath: cliStatusPath,
      allowedAccounts: ['family.ultra@gmail.com'],
      nowMs,
    });
    assert.equal('rate_estimate' in res4B.snapshot.pools[0], false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Round-4.5 Bypass 6A & 6B: catches /mnt/, /gdrive/, expanded delimiters, and Windows forward-slash homedir', async () => {
  const mustThrow = [
    { device: { sync_note: '/mnt/c/Users/Alice/private/qwen.gguf' } },
    { device: { sync_note: '/gdrive/MyDrive/secret.gguf' } },
    { device: { sync_note: 'local/d:/secret_proj/llama.gguf' } },
    { device: { sync_note: '{C:\\Users\\Alice\\secret}' } },
    { device: { sync_note: '</home/alice/models/m.gguf>' } },
    { device: { sync_note: 'ollama//home/alice/m.gguf' } },
    { device: { sync_note: '`/Users/Alice/code`' } },
    { device: { sync_note: 'err;D:/CustomHome/Alice/m.gguf' } },
  ];
  for (const sample of mustThrow) {
    assert.throws(
      () => assertNoPiiLeak(sample),
      (err) => err.code === 'PII_VIOLATION',
      `Expected PII_VIOLATION for ${JSON.stringify(sample)}`
    );
  }

  // Still zero false positives on safe values
  assert.equal(
    assertNoPiiLeak({
      device: { sync_note: 'https://example.com/a' },
      hourly: [{ models: [{ model_id: 'gemini-2.5-pro' }, { model_id: 'claude-sonnet-4/thinking' }] }],
    }),
    true
  );

  // Bypass 6B end-to-end: Windows homedir backslash normalized to forward-slash blocks leak in runCollectOnce
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-r45-6b-'));
  try {
    const dataDir = path.join(tmpDir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const dbPath = path.join(dataDir, 'trajectory_store.sqlite');
    const nowMs = Date.parse('2026-12-10T10:00:00Z');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE ledger_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO ledger_meta VALUES ('schema_version', '1');
      CREATE TABLE conversations (cascade_id TEXT PRIMARY KEY, lower_id TEXT, updated_at_ms INTEGER, meta_json TEXT);
      CREATE TABLE steps (cascade_id TEXT, pos INTEGER, accounting_json TEXT, PRIMARY KEY (cascade_id, pos));
    `);
    db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?)').run(
      'c1',
      'c1',
      nowMs,
      JSON.stringify({ accountName: 'family@gmail.com' })
    );
    // Use a Windows homedir and a non-delimited prefix so ONLY the forward-slash homedir in forbiddenStrings catches it
    const fakeHome = 'D:\\CustomHome\\Alice';
    const tuple = [0, nowMs - 1000, 4, 'prefixD:/CustomHome/Alice/m.gguf', null, 'local', 'm', 'api', 1, 100, 0, 50, 0, 50, 1, 10, 0.1, 'ok', 1, null, null];
    db.prepare('INSERT INTO steps VALUES (?, ?, ?)').run('c1', 0, JSON.stringify(tuple));
    db.close();

    await assert.rejects(
      () =>
        runCollectOnce({
          argv: [
            '--once',
            '--dry-run',
            '--data-dir',
            dataDir,
            '--accounts',
            'family@gmail.com',
            '--token',
            'agy_mem_test6b',
          ],
          env: {},
          homedir: fakeHome,
          collectorRoot: tmpDir,
          nowMs,
        }),
      (err) => err.code === 'PII_VIOLATION'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Round-4.5 Bypass 7A & 7B: ISO updatedAtMs parses cleanly, Infinity observed_at_ms/sent_at_ms clamps to 0, and undated parsed.days[] entries are skipped', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-r45-7ab-'));
  try {
    const nowMs = Date.parse('2026-12-12T10:00:00Z');
    const historyPath = path.join(tmpDir, 'account_quota_history.json');
    const isoTs = '2026-12-12T09:55:00Z';

    // Bypass 7A (part 1): ISO updatedAtMs without latestSnapshot parses properly instead of collapsing to 0
    fs.writeFileSync(
      historyPath,
      JSON.stringify({
        schemaVersion: 1,
        accounts: {
          'family@gmail.com': {
            updatedAtMs: isoTs,
            pools: {
              Gemini: { label: 'Gemini', points: [[Date.parse(isoTs), 90, 85]] },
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
    assert.equal(extracted.snapshot.observed_at_ms, Date.parse(isoTs));
    assert.equal(extracted.snapshot.is_stale, false);

    // Bypass 7A (part 2): Infinity observed_at_ms & sent_at_ms clamp safely to 0 (valid JSON non-neg int)
    const payload = buildIngestPayload({
      device: {
        device_id: 'win-inf01',
        device_label: 'Win-PC',
        os: 'win32',
        is_ephemeral: false,
        account_mode: 'verified_account',
        collector_version: '1.3.0',
        usage_monitor_version: null,
        sync_status: 'ok',
        sync_note: null,
      },
      syncWindow: { from_bucket_ms: 1796832000000, to_bucket_ms: 1796832000000 },
      hourly: [],
      quotaSnapshot: { observed_at_ms: Infinity, is_stale: false, pools: [] },
      sentAtMs: Infinity,
    });
    assert.equal(payload.sent_at_ms, 0);
    assert.equal(payload.quota_snapshot.observed_at_ms, 0);

    // Bypass 7B: undated entry inside parsed.days[] is skipped instead of anchoring to nowMs
    const undatedDayRes = collectUsageAndQuota({
      source: 'cli-fallback',
      dbPath: path.join(tmpDir, 'none.sqlite'),
      quotaHistoryPath: path.join(tmpDir, 'none.json'),
      pluginDir: tmpDir,
      allowedAccounts: ['family@gmail.com'],
      effectiveMinMs: Date.parse('2026-12-10T00:00:00+08:00'),
      nowMs,
      cliRunner: () =>
        JSON.stringify({
          days: [
            {
              models: [{ modelId: 'claude-sonnet-4-6', calls: 5, inputTokens: 1000, outputTokens: 100 }],
            },
          ],
        }),
    });
    assert.equal(undatedDayRes.usage.steps.length, 0);
    assert.match(undatedDayRes.usage.syncNote, /undated/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
