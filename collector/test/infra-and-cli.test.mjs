import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { applyOnceJitter, runCollectOnce } from '../bin/agy-family-collect.mjs';
import { runDoctor } from '../bin/agy-family-doctor.mjs';
import { DEFAULT_TRACKING_START_MS } from '../lib/config.mjs';
import {
  createHttpClient,
  matchesNoProxy,
  parseMacScutilProxy,
  parseWindowsRegProxy,
  resolveProxyUrl,
} from '../lib/http-client.mjs';
import { createCloudflareWorkerSink } from '../lib/sinks/cloudflare-worker.mjs';
import {
  acquireLock,
  LockBusyError,
  readState,
  writeStateAtomic,
} from '../lib/state-store.mjs';
import { STEP_FLAGS } from '../lib/usage-adapter.mjs';

test('state-store enforces single-instance lock, recovers stale locks, and writes state atomically', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-state-test-'));
  try {
    const lockPath = path.join(tmpDir, '.lock');
    const statePath = path.join(tmpDir, 'state.json');

    const lock1 = acquireLock(lockPath);
    assert.throws(() => acquireLock(lockPath), LockBusyError);
    lock1.release();
    assert.equal(fs.existsSync(lockPath), false);

    // Simulate stale lock from dead PID / expired timestamp
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 9999999, startedAtMs: 1000 }));
    const lock2 = acquireLock(lockPath, { staleTtlMs: 60000 });
    lock2.release();

    // Atomic state read/write
    writeStateAtomic(statePath, { deviceId: 'win-11223344', lastSuccessAtMs: 1796900000000 });
    const loaded = readState(statePath);
    assert.equal(loaded.schemaVersion, 1);
    assert.equal(loaded.deviceId, 'win-11223344');
    assert.equal(loaded.lastSuccessAtMs, 1796900000000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('http-client parses Windows WinINET, macOS scutil, NO_PROXY, and resolves proxy priority', () => {
  const regOut = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7891
    ProxyOverride    REG_SZ    localhost;127.*;*.local;<local>
`;
  const winParsed = parseWindowsRegProxy(regOut, 'https:');
  assert.equal(winParsed.url, 'http://127.0.0.1:7891');
  assert.equal(winParsed.source, 'windows-wininet');

  const scutilOut = `
<dictionary> {
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7891
  HTTPSProxy : 127.0.0.1
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
  }
}
`;
  const macParsed = parseMacScutilProxy(scutilOut, 'https:');
  assert.equal(macParsed.url, 'http://127.0.0.1:7891');
  assert.equal(macParsed.source, 'macos-scutil');

  assert.equal(matchesNoProxy('api.internal.local', '*.local,localhost'), true);
  assert.equal(matchesNoProxy('quota.example.com', '*.local,localhost'), false);

  // Config proxy beats env proxy beats OS proxy
  const r1 = resolveProxyUrl({
    configProxy: '127.0.0.1:8080',
    targetUrl: 'https://quota.example.com/api/v1/health',
    env: { HTTPS_PROXY: 'http://127.0.0.1:9999' },
  });
  assert.equal(r1.url, 'http://127.0.0.1:8080');
  assert.equal(r1.source, 'config');

  const r2 = resolveProxyUrl({
    configProxy: null,
    targetUrl: 'https://quota.example.com/api/v1/health',
    env: { HTTPS_PROXY: 'http://127.0.0.1:9999' },
  });
  assert.equal(r2.url, 'http://127.0.0.1:9999');
  assert.equal(r2.source, 'env');
});

test('http-client retries on 503, does not retry on 401, and cloudflare-worker sink chunks >744 hours', async () => {
  let ingestCalls = 0;
  let healthAttempts = 0;
  const receivedBatches = [];

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/api/v1/health') {
        healthAttempts += 1;
        if (healthAttempts === 1) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'transient' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, schema_version: 1, pool_mode: 'shared' }));
        return;
      }

      if (req.url === '/api/v1/ingest') {
        ingestCalls += 1;
        if (req.headers.authorization !== 'Bearer valid-token') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: { code: 'UNAUTHORIZED', message: 'bad token' } }));
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        receivedBatches.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            member_id: 'hajimi',
            device_id: body.device.device_id,
            hours_upserted: body.hourly.length,
            models_upserted: body.hourly.length,
            pools_updated: body.quota_snapshot ? ['gemini'] : [],
            cycles_opened: [],
            server_time_ms: Date.now(),
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const client = createHttpClient({ maxRetries: 2, baseRetryDelayMs: 20 });
    const sink = createCloudflareWorkerSink({
      endpoint: baseUrl,
      token: 'valid-token',
      httpClient: client,
    });

    // Retry succeeds on 2nd attempt after 503
    const health = await sink.health();
    assert.equal(health.ok, true);
    assert.equal(healthAttempts, 2);

    // 401 does NOT retry
    const badSink = createCloudflareWorkerSink({
      endpoint: baseUrl,
      token: 'wrong-token',
      httpClient: client,
    });
    await assert.rejects(() => badSink.send({ device: { device_id: 'win-1234' }, hourly: [], sync_window: {} }), {
      status: 401,
      code: 'UNAUTHORIZED',
    });
    assert.equal(ingestCalls, 1);

    // Chunking: 750 hours splits into 744 + 6, with quota_snapshot only on the final batch
    const hourly750 = Array.from({ length: 750 }, (_, i) => ({
      bucket_hour: '2026-12-10 00:00',
      bucket_start_ms: DEFAULT_TRACKING_START_MS + i * 3600000,
      report_date: '2026-12-10',
      totals: {
        calls: 1,
        sessions: 1,
        input_tokens: 10,
        cache_read_tokens: 0,
        output_tokens: 10,
        thinking_tokens: 0,
        total_tokens: 20,
        cost_usd: 0.001,
        saved_cost_usd: 0,
        unpriced_calls: 0,
      },
      models: [],
    }));

    const result = await sink.send({
      schema_version: 1,
      sent_at_ms: Date.now(),
      device: { device_id: 'win-1234' },
      sync_window: { timezone: 'Asia/Shanghai', from_bucket_ms: DEFAULT_TRACKING_START_MS, to_bucket_ms: DEFAULT_TRACKING_START_MS },
      hourly: hourly750,
      quota_snapshot: { observed_at_ms: Date.now(), is_stale: false, tier: {}, pools: [] },
    });

    assert.equal(result.batches_sent, 2);
    assert.equal(result.hours_upserted, 750);
    assert.equal(receivedBatches[0].hourly.length, 744);
    assert.equal(receivedBatches[0].quota_snapshot, null);
    assert.equal(receivedBatches[1].hourly.length, 6);
    assert.notEqual(receivedBatches[1].quota_snapshot, null);
  } finally {
    server.close();
  }
});

test('end-to-end runCollectOnce (--dry-run & live) and runDoctor against SQLite + quota fixtures', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-e2e-test-'));
  const pluginDir = path.join(tmpDir, 'plugin');
  const dataDir = path.join(tmpDir, 'data');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const nowMs = Date.parse('2026-12-10T10:30:00Z'); // 2026-12-10 18:30 UTC+8
  const stepMs = Date.parse('2026-12-10T08:15:00Z'); // 2026-12-10 16:15 UTC+8

  fs.writeFileSync(path.join(pluginDir, 'package.json'), JSON.stringify({ version: '1.6.2' }));
  fs.writeFileSync(
    path.join(pluginDir, 'pricing-catalog.json'),
    JSON.stringify({
      schemaVersion: 1,
      updatedAt: '2026-12-10T00:00:00Z',
      pricing: {
        'claude-sonnet-4-6': { input: 3, cache: 0.3, output: 15, short: 'sonnet', family: 'Claude' },
      },
    })
  );

  // SQLite ledger fixture
  const db = new DatabaseSync(path.join(dataDir, 'trajectory_store.sqlite'));
  db.exec(`
    CREATE TABLE ledger_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE conversations (cascade_id TEXT PRIMARY KEY, lower_id TEXT NOT NULL UNIQUE, updated_at_ms INTEGER NOT NULL, meta_json TEXT NOT NULL);
    CREATE TABLE steps (cascade_id TEXT NOT NULL, pos INTEGER NOT NULL, accounting_json TEXT NOT NULL, PRIMARY KEY (cascade_id, pos));
  `);
  db.prepare('INSERT INTO ledger_meta VALUES (?, ?)').run('schema_version', '1');
  db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?)').run(
    'conv-1',
    'conv-1',
    stepMs,
    JSON.stringify({ accountName: 'hajimi@gmail.com' })
  );
  const tuple = [
    0, stepMs, STEP_FLAGS.COMPLETE, 'claude-sonnet-4-6', null, 'anthropic', 'Sonnet', 'api', 1,
    10000, 100000, 2000, 500, 1500, 20, 40, 0.4, 'ok', 1, null, null,
  ];
  db.prepare('INSERT INTO steps VALUES (?, ?, ?)').run('conv-1', 0, JSON.stringify(tuple));
  db.close();

  // Quota fixture
  fs.writeFileSync(
    path.join(dataDir, 'account_quota_history.json'),
    JSON.stringify({
      schemaVersion: 1,
      updatedAt: new Date(nowMs - 60000).toISOString(),
      accounts: {
        'hajimi@gmail.com': {
          updatedAtMs: nowMs - 60000,
          pools: {
            'Claude & GPT': { label: 'Claude & GPT', reset5hMs: nowMs + 7200000, resetWeeklyMs: nowMs + 6 * 86400000, points: [[nowMs - 60000, 75, 88]] },
          },
          latestSnapshot: {
            fetchedAt: new Date(nowMs - 60000).toISOString(),
            tierId: 'ultra_20x',
            tierName: 'Ultra 20x',
            tierMultiplier: 20,
            planName: 'Google AI Ultra',
            pools: [{ poolKey: 'claude_gpt', poolLabel: 'Claude & GPT', remainingPct: 75, weeklyRemainingPct: 88 }],
          },
        },
      },
    })
  );

  // Mock Worker server
  let uploadedPayload = null;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/api/v1/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, schema_version: 1, pool_mode: 'shared' }));
        return;
      }
      if (req.url === '/api/v1/ingest') {
        uploadedPayload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            member_id: 'hajimi',
            device_id: uploadedPayload.device.device_id,
            hours_upserted: uploadedPayload.hourly.length,
            models_upserted: 1,
            pools_updated: ['claude_gpt'],
            cycles_opened: [],
            server_time_ms: nowMs,
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const endpoint = `http://127.0.0.1:${port}`;

  try {
    const dryOutFile = path.join(tmpDir, 'dryrun.json');
    const stateFile = path.join(tmpDir, 'state.json');
    const lockFile = path.join(tmpDir, '.lock');

    const baseEnv = {
      AGY_FAMILY_ENDPOINT: endpoint,
      AGY_FAMILY_TOKEN: 'test-member-token',
      AGY_FAMILY_ACCOUNTS: 'hajimi@gmail.com',
      AGY_FAMILY_PLUGIN_DIR: pluginDir,
      USAGE_MONITOR_DATA_DIR: dataDir,
      AGY_FAMILY_STATE_FILE: stateFile,
      AGY_FAMILY_LOCK_FILE: lockFile,
    };

    // 1. Dry-run writes file and does not call server
    const dryRes = await runCollectOnce({
      argv: ['--once', '--dry-run', '--output', dryOutFile],
      env: baseEnv,
      cwd: tmpDir,
      collectorRoot: tmpDir,
      nowMs,
      logger: null,
    });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    assert.equal(uploadedPayload, null);
    assert.equal(fs.existsSync(dryOutFile), true);
    assert.equal(dryRes.summary.hours, 1);
    assert.equal(dryRes.summary.calls, 1);

    // 2. Live run uploads payload & updates state.json
    const liveRes = await runCollectOnce({
      argv: ['--once'],
      env: baseEnv,
      cwd: tmpDir,
      collectorRoot: tmpDir,
      nowMs,
      logger: null,
    });
    assert.equal(liveRes.ok, true);
    assert.equal(liveRes.dryRun, false);
    assert.notEqual(uploadedPayload, null);
    assert.equal(uploadedPayload.hourly[0].bucket_hour, '2026-12-10 16:00');
    assert.equal(uploadedPayload.device.usage_monitor_version, '1.6.2');
    assert.equal(uploadedPayload.quota_snapshot.pools[0].remaining_weekly_pct, 88);

    const savedState = readState(stateFile);
    assert.equal(savedState.lastSuccessAtMs, nowMs);
    assert.equal(savedState.deviceId, uploadedPayload.device.device_id);

    // 3. Doctor self-check passes all checks
    const report = await runDoctor({
      argv: [],
      env: baseEnv,
      cwd: tmpDir,
      collectorRoot: tmpDir,
      nowMs,
    });
    assert.equal(report.ok, true);
    const accountsCheck = report.checks.find((c) => c.id === 'accounts_match');
    assert.equal(accountsCheck.status, 'ok');
    assert.equal(accountsCheck.details.matched[0], 'ha***@gmail.com');

    // 4. Subprocess CLI smoke test (verifies Unicode path isMainModule + --json output)
    // Use async execFile so the parent event loop continues serving the local mock HTTP server
    const execFileAsync = promisify(execFile);
    const collectorRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const { stdout: doctorOut } = await execFileAsync(
      process.execPath,
      [path.join(collectorRoot, 'bin', 'agy-family-doctor.mjs'), '--json'],
      {
        cwd: tmpDir,
        env: { ...process.env, ...baseEnv },
        encoding: 'utf8',
      }
    );
    const parsedDoctor = JSON.parse(doctorOut);
    assert.equal(parsedDoctor.ok, true);
    assert.equal(parsedDoctor.dryRunSummary.calls, 1);
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('http-client routes HTTP requests through explicit proxy and handles CONNECT rejection cleanly', async () => {
  let proxiedTargetUrl = null;
  let connectTarget = null;

  const proxyServer = http.createServer((req, res) => {
    proxiedTargetUrl = req.url;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, via: 'mock-proxy' }));
  });
  proxyServer.on('connect', (req, clientSocket) => {
    connectTarget = req.url;
    clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
    clientSocket.end();
  });

  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  const { port } = proxyServer.address();

  try {
    const client = createHttpClient({
      proxy: `http://127.0.0.1:${port}`,
      maxRetries: 0,
      timeoutMs: 3000,
    });

    const httpRes = await client.requestJson({ url: 'http://example.test/api/v1/health' });
    assert.equal(httpRes.data.ok, true);
    assert.equal(httpRes.data.via, 'mock-proxy');
    assert.equal(proxiedTargetUrl, 'http://example.test/api/v1/health');

    await assert.rejects(
      () => client.requestJson({ url: 'https://quota.example.com/api/v1/health' }),
      { code: 'PROXY_CONNECT_FAILED', status: 407 }
    );
    assert.equal(connectTarget, 'quota.example.com:443');
  } finally {
    proxyServer.close();
  }
});

test('--once honors --jitter N (skipped on --dry-run and --jitter 0), while bare --once defaults to 0s and --daemon defaults to 30s', async () => {
  const sleeps = [];
  const fakeSleep = async (ms) => {
    sleeps.push(ms);
  };

  // Direct helper checks
  assert.equal(
    await applyOnceJitter({ jitterSec: 30, dryRun: false, daemon: false, randomFn: () => 0.5, sleepFn: fakeSleep }),
    15000
  );
  assert.deepEqual(sleeps, [15000]);

  assert.equal(
    await applyOnceJitter({ jitterSec: 30, dryRun: true, daemon: false, randomFn: () => 0.5, sleepFn: fakeSleep }),
    0
  );
  assert.equal(
    await applyOnceJitter({ jitterSec: 0, dryRun: false, daemon: false, randomFn: () => 0.5, sleepFn: fakeSleep }),
    0
  );
  assert.equal(
    await applyOnceJitter({ jitterSec: 30, dryRun: false, daemon: true, randomFn: () => 0.5, sleepFn: fakeSleep }),
    0
  );
  assert.deepEqual(sleeps, [15000]);

  // End-to-end runCollectOnce check with --once --jitter 30 vs --once --jitter 30 --dry-run vs --once --jitter 0
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-jitter-test-'));
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          member_id: 'hajimi',
          device_id: 'win-jitter',
          hours_upserted: 0,
          models_upserted: 0,
          pools_updated: [],
          cycles_opened: [],
          server_time_ms: Date.now(),
        })
      );
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const env = {
      AGY_FAMILY_ENDPOINT: `http://127.0.0.1:${port}`,
      AGY_FAMILY_TOKEN: 'tok',
      AGY_FAMILY_ACCOUNTS: 'hajimi@gmail.com',
      AGY_FAMILY_SOURCE: 'cli-fallback',
      AGY_FAMILY_STATE_FILE: path.join(tmpDir, 'state.json'),
      AGY_FAMILY_LOCK_FILE: path.join(tmpDir, '.lock'),
    };

    const recordedSleeps = [];
    const resWithJitter = await runCollectOnce({
      argv: ['--once', '--jitter', '30'],
      env,
      cwd: tmpDir,
      collectorRoot: tmpDir,
      logger: null,
      randomFn: () => 0.4,
      sleepFn: async (ms) => recordedSleeps.push(ms),
    });
    assert.equal(resWithJitter.jitterAppliedMs, 12000);
    assert.deepEqual(recordedSleeps, [12000]);

    const resDryRun = await runCollectOnce({
      argv: ['--once', '--jitter', '30', '--dry-run'],
      env,
      cwd: tmpDir,
      collectorRoot: tmpDir,
      logger: null,
      randomFn: () => 0.4,
      sleepFn: async (ms) => recordedSleeps.push(ms),
    });
    assert.equal(resDryRun.jitterAppliedMs, 0);
    assert.deepEqual(recordedSleeps, [12000]);

    const resZero = await runCollectOnce({
      argv: ['--once', '--jitter', '0'],
      env,
      cwd: tmpDir,
      collectorRoot: tmpDir,
      logger: null,
      randomFn: () => 0.4,
      sleepFn: async (ms) => recordedSleeps.push(ms),
    });
    assert.equal(resZero.jitterAppliedMs, 0);
    assert.deepEqual(recordedSleeps, [12000]);

    // Bare --once defaults to 0s (no delay)
    const resDefaultOnce = await runCollectOnce({
      argv: ['--once'],
      env,
      cwd: tmpDir,
      collectorRoot: tmpDir,
      logger: null,
      randomFn: () => 0.4,
      sleepFn: async (ms) => recordedSleeps.push(ms),
    });
    assert.equal(resDefaultOnce.config.cli.jitterSec, 0);
    assert.equal(resDefaultOnce.jitterAppliedMs, 0);
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
