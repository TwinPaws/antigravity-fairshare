#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  aggregateStepsToHourly,
  assertNoPiiLeak,
  buildIngestPayload,
  resolveSyncWindow,
  summarizePayload,
} from '../lib/aggregator.mjs';
import { COLLECTOR_VERSION } from '../lib/config.mjs';
import { resolveProxyUrl } from '../lib/http-client.mjs';
import { loadPricingCatalog } from '../lib/pricing.mjs';
import { createCloudflareWorkerSink } from '../lib/sinks/cloudflare-worker.mjs';
import { collectUsageAndQuota } from '../lib/usage-adapter.mjs';
import { loadConfigWithState } from './agy-family-collect.mjs';

function parseNodeVersion(versionStr = process.versions.node) {
  const parts = String(versionStr).split('.').map((n) => Number(n) || 0);
  return { major: parts[0] || 0, minor: parts[1] || 0, patch: parts[2] || 0 };
}

function isNodeVersionSupported(versionStr = process.versions.node) {
  const v = parseNodeVersion(versionStr);
  return v.major > 22 || (v.major === 22 && v.minor >= 5);
}

export function maskEmail(email) {
  const str = String(email || '').trim();
  const at = str.indexOf('@');
  if (at <= 0) return '***';
  const local = str.slice(0, at);
  const domain = str.slice(at + 1);
  const shown = local.length <= 2 ? local[0] : local.slice(0, 2);
  return `${shown}***@${domain}`;
}

export async function runDoctor({
  argv = [],
  env = process.env,
  cwd = process.cwd(),
  homedir,
  platform,
  collectorRoot,
  nowMs = Date.now(),
  httpClient = null,
  cliRunner = null,
} = {}) {
  const checks = [];
  const addCheck = (id, status, message, details = null) => {
    checks.push({ id, status, message, details });
  };

  // 1. Node version >= 22.5
  const nodeOk = isNodeVersionSupported(process.versions.node);
  addCheck(
    'node_version',
    nodeOk ? 'ok' : 'fail',
    `Node.js v${process.versions.node} (${nodeOk ? '>= 22.5.0 required' : 'requires >= 22.5.0'})`
  );

  // 2. node:sqlite availability
  let sqliteAvailable = false;
  try {
    const sqliteMod = await import('node:sqlite');
    sqliteAvailable = typeof sqliteMod.DatabaseSync === 'function';
  } catch {
    sqliteAvailable = false;
  }
  addCheck(
    'node_sqlite',
    sqliteAvailable ? 'ok' : 'fail',
    sqliteAvailable ? 'Built-in node:sqlite (DatabaseSync) available' : 'Built-in node:sqlite unavailable'
  );

  // 3. Config resolution
  let config;
  let existingState = null;
  try {
    const loaded = loadConfigWithState({
      argv,
      env,
      cwd,
      homedir,
      platform,
      collectorRoot,
      nowMs,
    });
    config = loaded.config;
    existingState = loaded.existingState;
  } catch (err) {
    addCheck('config', 'fail', `Config resolution failed: ${err.message}`);
    return {
      ok: false,
      collectorVersion: COLLECTOR_VERSION,
      checks,
      dryRunSummary: null,
    };
  }

  const tokenConfigured = Boolean(config.token && !config.token.startsWith('REPLACE_WITH_'));
  addCheck(
    'config',
    tokenConfigured && config.allowedAccounts.length > 0 ? 'ok' : 'warn',
    `endpoint=${config.endpoint}, device=${config.deviceId} (${config.deviceLabel}, ephemeral=${config.isEphemeral}), allowedAccounts=${config.allowedAccounts.length}, token=${tokenConfigured ? 'configured' : 'missing'}`,
    {
      configPath: config.configPath,
      configSource: config.configSource,
      endpoint: config.endpoint,
      deviceId: config.deviceId,
      deviceLabel: config.deviceLabel,
      os: config.os,
      isEphemeral: config.isEphemeral,
      minTimestampMs: config.minTimestampMs,
      syncDays: config.syncDays,
      source: config.source,
      tokenConfigured,
      allowedAccountsCount: config.allowedAccounts.length,
    }
  );

  if (config.insecureEndpoint) {
    addCheck(
      'insecure_endpoint',
      'warn',
      `Endpoint ${config.endpoint} uses plaintext http:// on a non-loopback host; migrate to https://`
    );
  }

  // 4. usage-monitor plugin dir & pricing catalog
  const catalog = loadPricingCatalog({
    pluginPricingPath: config.paths.pluginPricingPath,
    remotePricingPath: config.paths.remotePricingPath,
  });
  const pricingCount = Object.keys(catalog.pricing || {}).length;
  addCheck(
    'usage_monitor_paths',
    config.paths.dataDirExists ? 'ok' : 'warn',
    `pluginDir=${config.paths.pluginDirExists ? 'found' : 'missing'} (v${config.paths.usageMonitorVersion || 'unknown'}), dataDir=${config.paths.dataDirExists ? 'found' : 'missing'}, pricing=${catalog.source} (${pricingCount} models)`,
    {
      pluginDir: config.paths.pluginDir,
      pluginDirExists: config.paths.pluginDirExists,
      dataDir: config.paths.dataDir,
      dataDirExists: config.paths.dataDirExists,
      pricingSource: catalog.source,
      pricingModelsCount: pricingCount,
      pricingUpdatedAt: catalog.updatedAt,
    }
  );

  // 5 & 6 & 7. SQLite schema, local accounts vs allowedAccounts, quota history freshness
  const syncWindow = resolveSyncWindow({
    nowMs,
    trackingStartMs: config.minTimestampMs,
    syncDays: config.syncDays,
    backfill: config.cli.backfill,
    sinceMs: config.cli.sinceMs,
    lastSuccessAtMs: existingState?.lastSuccessAtMs ?? null,
  });

  const collected = collectUsageAndQuota({
    source: config.source,
    dbPath: config.paths.dbPath,
    quotaHistoryPath: config.paths.quotaHistoryPath,
    cliStatusSnapshotPath: config.paths.cliStatusSnapshotPath,
    pluginDir: config.paths.pluginDir,
    allowedAccounts: config.allowedAccounts,
    effectiveMinMs: syncWindow.effectiveMinMs,
    maxMs: nowMs + 60000,
    scanAll: syncWindow.scanAll,
    copyDb: config.copyDb,
    nowMs,
    cliRunner,
  });

  if (collected.usage.found && collected.usage.schemaVersion === '1') {
    addCheck(
      'sqlite_schema',
      'ok',
      `trajectory_store.sqlite schema_version="1" (snapshotCopy=${collected.usage.usedSnapshotCopy}, scanned=${collected.usage.stats.scannedSteps}, accepted=${collected.usage.stats.acceptedSteps})`,
      collected.usage.stats
    );
  } else if (collected.usage.status === 'schema_warn') {
    addCheck('sqlite_schema', 'fail', collected.usage.syncNote || 'SQLite schema mismatch');
  } else if (collected.usage.status === 'cli_fallback') {
    addCheck(
      'sqlite_schema',
      'warn',
      `SQLite absent; using cli-fallback mode (${collected.usage.syncNote})`
    );
  } else {
    addCheck('sqlite_schema', 'warn', `trajectory_store.sqlite not found at ${config.paths.dbPath}`);
  }

  // Local accounts comparison
  const allDetected = Array.from(
    new Set([
      ...(collected.usage.detectedAccounts || []),
      ...(collected.quota.detectedAccounts || []),
    ])
  ).sort();
  const allowedSet = new Set(config.allowedAccounts);
  const matched = allDetected.filter((a) => allowedSet.has(a));
  const unmatchedDetected = allDetected.filter((a) => !allowedSet.has(a));
  const formatAcct = (a) => (config.cli.showAccounts ? a : maskEmail(a));

  const accountStatus =
    config.allowedAccounts.length === 0
      ? 'warn'
      : allDetected.length === 0
        ? 'warn'
        : matched.length > 0
          ? 'ok'
          : 'fail';
  addCheck(
    'accounts_match',
    accountStatus,
    `detected=${allDetected.length}, allowed=${config.allowedAccounts.length}, matched=${matched.length} [${matched.map(formatAcct).join(', ') || 'none'}]`,
    {
      matched: matched.map(formatAcct),
      ignoredLocalAccounts: unmatchedDetected.map(formatAcct),
      configuredAllowed: config.allowedAccounts.map(formatAcct),
    }
  );

  // Quota history freshness
  if (collected.quota.snapshot) {
    const snap = collected.quota.snapshot;
    const ageMin = snap.observed_at_ms > 0 ? Math.round((nowMs - snap.observed_at_ms) / 60000) : null;
    addCheck(
      'quota_history',
      snap.is_stale ? 'warn' : 'ok',
      `account_quota_history.json matched (${snap.pools.length} pools, age=${ageMin ?? '?'}m, stale=${snap.is_stale})`,
      {
        observedAtMs: snap.observed_at_ms,
        ageMinutes: ageMin,
        isStale: snap.is_stale,
        tier: snap.tier,
        pools: snap.pools.map((p) => ({
          pool_key: p.pool_key,
          remaining_5h_pct: p.remaining_5h_pct,
          remaining_weekly_pct: p.remaining_weekly_pct,
          recent_points: p.recent_points.length,
        })),
      }
    );
  } else {
    addCheck(
      'quota_history',
      'warn',
      collected.quota.found
        ? 'account_quota_history.json found, but no entry matched allowedAccounts'
        : 'account_quota_history.json not found yet'
    );
  }

  // 8. Proxy detection
  const proxyInfo = resolveProxyUrl({
    configProxy: config.proxy,
    targetUrl: `${config.endpoint}/api/v1/health`,
    env,
    platform,
  });
  addCheck(
    'proxy',
    'ok',
    proxyInfo.url
      ? `Proxy resolved via ${proxyInfo.source}: ${proxyInfo.url.replace(/\/\/[^@]+@/, '//***@')}`
      : `Direct connection (${proxyInfo.source})`,
    { source: proxyInfo.source, configured: Boolean(proxyInfo.url) }
  );

  // 9. Remote /api/v1/health ping
  if (config.cli.offline) {
    addCheck('remote_health', 'warn', 'Skipped /api/v1/health ping (--offline)');
  } else {
    try {
      const sink = createCloudflareWorkerSink({
        endpoint: config.endpoint,
        token: config.token,
        proxy: config.proxy,
        timeoutMs: 8000,
        maxRetries: 1,
        httpClient,
      });
      const t0 = Date.now();
      const health = await sink.health();
      const latencyMs = Date.now() - t0;
      addCheck(
        'remote_health',
        'ok',
        `GET ${config.endpoint}/api/v1/health -> 200 OK (${latencyMs}ms, schema=${health.schema_version}, pool_mode=${health.pool_mode})`,
        { latencyMs, health }
      );
    } catch (err) {
      addCheck('remote_health', 'fail', `GET ${config.endpoint}/api/v1/health failed: ${err.message}`);
    }
  }

  // 10. Dry-run summary + PII guard check
  const hourly =
    collected.usage.status === 'schema_warn'
      ? []
      : aggregateStepsToHourly(collected.usage.steps, catalog, {
          effectiveMinMs: syncWindow.effectiveMinMs,
          maxMs: nowMs + 60000,
        });

  const payload = buildIngestPayload({
    device: {
      device_id: config.deviceId,
      device_label: config.deviceLabel,
      os: config.os,
      is_ephemeral: config.isEphemeral,
      account_mode: collected.accountMode,
      collector_version: config.collectorVersion,
      usage_monitor_version: config.paths.usageMonitorVersion,
      sync_status: collected.syncStatus,
      sync_note: collected.syncNote,
    },
    syncWindow,
    hourly,
    quotaSnapshot: collected.quota.snapshot,
    sentAtMs: nowMs,
  });

  let piiClean = false;
  try {
    const resolvedHome = homedir ?? os.homedir();
    assertNoPiiLeak(payload, {
      forbiddenEmails: [...config.allowedAccounts, ...allDetected],
      forbiddenStrings: [
        config.token,
        resolvedHome,
        resolvedHome ? resolvedHome.replace(/\\/g, '/') : null,
      ].filter(Boolean),
    });
    piiClean = true;
  } catch (err) {
    addCheck('pii_guard', 'fail', err.message);
  }

  const dryRunSummary = summarizePayload(payload);
  if (piiClean) {
    addCheck(
      'dry_run_summary',
      'ok',
      `Dry-run payload ready & PII-clean: hours=${dryRunSummary.hours}, calls=${dryRunSummary.calls}, tokens=${dryRunSummary.total_tokens}, cost=$${dryRunSummary.cost_usd.toFixed(4)}, saved=$${dryRunSummary.saved_cost_usd.toFixed(4)}`,
      dryRunSummary
    );
  }

  const hasFail = checks.some((c) => c.status === 'fail');
  return {
    ok: !hasFail,
    collectorVersion: COLLECTOR_VERSION,
    checks,
    dryRunSummary,
  };
}

function printDoctorReport(report) {
  process.stdout.write(`Antigravity Family Collector Doctor (v${report.collectorVersion})\n`);
  process.stdout.write('='.repeat(62) + '\n');
  for (const check of report.checks) {
    const tag = check.status === 'ok' ? '[OK]  ' : check.status === 'warn' ? '[WARN]' : '[FAIL]';
    process.stdout.write(`${tag} ${check.id}: ${check.message}\n`);
  }
  process.stdout.write('='.repeat(62) + '\n');
  process.stdout.write(
    report.ok ? 'Result: READY\n' : 'Result: ISSUES DETECTED (see [FAIL] items above)\n'
  );
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isMainModule()) {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(
      `Usage: node bin/agy-family-doctor.mjs [--config <path>] [--offline] [--json] [--show-accounts] [--ephemeral]\n`
    );
    process.exit(0);
  }
  (async () => {
    const report = await runDoctor({ argv });
    if (argv.includes('--json')) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      printDoctorReport(report);
    }
    process.exit(report.ok ? 0 : 1);
  })();
}
