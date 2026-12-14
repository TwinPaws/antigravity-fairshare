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
import { maybeRunAutoUpdate } from '../lib/auto-update.mjs';
import { COLLECTOR_VERSION, resolveConfig } from '../lib/config.mjs';
import { loadPricingCatalog } from '../lib/pricing.mjs';
import { createCloudflareWorkerSink } from '../lib/sinks/cloudflare-worker.mjs';
import { createFileDryRunSink } from '../lib/sinks/file-dryrun.mjs';
import { acquireLock, LockBusyError, readState, writeStateAtomic } from '../lib/state-store.mjs';
import { collectUsageAndQuota } from '../lib/usage-adapter.mjs';

export function printHelp() {
  const text = `
agy-family-collect v${COLLECTOR_VERSION} — Antigravity Family Quota Monitor Collector

Usage:
  node bin/agy-family-collect.mjs [options]

Modes:
  --once                       Run a single collection & upload cycle (default)
  --daemon                     Run continuously in a loop (SIGINT/SIGTERM flushes before exit)
  --interval <sec>             Daemon sync interval in seconds (default: 600)
  --jitter <sec>               Random jitter seconds (default: 30 in --daemon, 0 in --once; skipped on --dry-run)
  --dry-run                    Run full extraction + PII check without uploading to server
  --output <path>              Write dry-run payload JSON to file

Window & Source:
  --backfill <days|all>        Backfill N days or "all" (bounded by trackingStartAt)
  --since <YYYY-MM-DD|ISO>     Start sync window at exact date/timestamp (UTC+8 if YYYY-MM-DD)
  --source <mode>              auto | sqlite | cli-fallback (default: auto)
  --copy-db                    Copy SQLite (+WAL/SHM) to temp dir before read-only open

Identity & Config (priority: CLI > AGY_FAMILY_* env > config file):
  --config <path>              Path to config.json (optional if AGY_FAMILY_* env vars set)
  --ephemeral                  Ephemeral container mode (per-boot /tmp device_id, Colab)
  --endpoint <url>             Override Worker endpoint (default: https://quota.example.com)
  --token <token>              Override member ingest Bearer token
  --accounts <csv>             Comma-separated allowed Google account emails
  --device-id <id>             Override device_id
  --device-label <label>       Override device_label
  --proxy <url>                Override HTTP/HTTPS proxy URL
  --plugin-dir <path>          Override usage-monitor plugin directory
  --data-dir <path>            Override usage-monitor sidecar_data directory
  --no-auto-update             Disable background auto-update even if enabled in config/env
  -h, --help                   Show this help message
`.trim();
  process.stdout.write(`${text}\n`);
}

export function loadConfigWithState(options = {}) {
  const initial = resolveConfig(options);
  const existingState = readState(initial.stateFile);
  if (!existingState) {
    return { config: initial, existingState: null };
  }
  const config = resolveConfig({ ...options, existingState });
  return { config, existingState };
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function applyOnceJitter({
  jitterSec = 0,
  dryRun = false,
  daemon = false,
  randomFn = Math.random,
  sleepFn = defaultSleep,
} = {}) {
  if (daemon || dryRun || !Number.isFinite(jitterSec) || jitterSec <= 0) {
    return 0;
  }
  const delayMs = Math.floor(Math.max(0, Math.min(1, randomFn())) * jitterSec * 1000);
  if (delayMs > 0) {
    await sleepFn(delayMs);
  }
  return delayMs;
}

export async function runCollectOnce({
  argv = [],
  env = process.env,
  cwd = process.cwd(),
  homedir,
  platform,
  collectorRoot,
  nowMs = null,
  httpClient = null,
  cliRunner = null,
  updaterRunner = null,
  windowsShell = null,
  probeRunner = null,
  allowGitRepo = false,
  logger = console,
  randomFn = Math.random,
  sleepFn = defaultSleep,
} = {}) {
  const initialNowMs = nowMs ?? Date.now();
  const { config, existingState } = loadConfigWithState({
    argv,
    env,
    cwd,
    homedir,
    platform,
    collectorRoot,
    nowMs: initialNowMs,
  });

  if (config.cli.help) {
    return { help: true };
  }

  if (!config.cli.dryRun && config.source !== 'cli-fallback' && config.allowedAccounts.length === 0) {
    throw new Error(
      'No allowedAccounts configured. Set allowedAccounts in config.json, AGY_FAMILY_ACCOUNTS, or --accounts.'
    );
  }

  const jitterAppliedMs = await applyOnceJitter({
    jitterSec: config.cli.jitterSec,
    dryRun: config.cli.dryRun,
    daemon: config.cli.daemon,
    randomFn,
    sleepFn,
  });
  const effectiveNowMs = nowMs ?? Date.now();

  const lock = acquireLock(config.lockFile, { nowMs: effectiveNowMs });
  try {
    const syncWindow = resolveSyncWindow({
      nowMs: effectiveNowMs,
      trackingStartMs: config.minTimestampMs,
      syncDays: config.syncDays,
      backfill: config.cli.backfill,
      sinceMs: config.cli.sinceMs,
      lastSuccessAtMs: existingState?.lastSuccessAtMs ?? null,
    });

    const catalog = loadPricingCatalog({
      pluginPricingPath: config.paths.pluginPricingPath,
      remotePricingPath: config.paths.remotePricingPath,
    });

    const collected = collectUsageAndQuota({
      source: config.source,
      dbPath: config.paths.dbPath,
      quotaHistoryPath: config.paths.quotaHistoryPath,
      cliStatusSnapshotPath: config.paths.cliStatusSnapshotPath,
      pluginDir: config.paths.pluginDir,
      allowedAccounts: config.allowedAccounts,
      effectiveMinMs: syncWindow.effectiveMinMs,
      maxMs: effectiveNowMs + 60000,
      scanAll: syncWindow.scanAll,
      copyDb: config.copyDb,
      nowMs: effectiveNowMs,
      cliRunner,
    });

    const hourly =
      collected.usage.status === 'schema_warn'
        ? []
        : aggregateStepsToHourly(collected.usage.steps, catalog, {
            effectiveMinMs: syncWindow.effectiveMinMs,
            maxMs: effectiveNowMs + 60000,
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
      sentAtMs: effectiveNowMs,
    });

    // Hard PII safety gate before any sink sees the payload
    const resolvedHome = homedir ?? os.homedir();
    assertNoPiiLeak(payload, {
      forbiddenEmails: [
        ...config.allowedAccounts,
        ...(collected.usage.detectedAccounts || []),
        ...(collected.quota.detectedAccounts || []),
      ],
      forbiddenStrings: [
        config.token,
        resolvedHome,
        resolvedHome ? resolvedHome.replace(/\\/g, '/') : null,
      ].filter(Boolean),
    });

    if (config.insecureEndpoint && logger && typeof logger.warn === 'function') {
      logger.warn(
        `[WARN] insecure_endpoint: ${config.endpoint} uses plaintext http://; migrate to https://`
      );
    }

    const summary = summarizePayload(payload);

    if (config.cli.dryRun) {
      const drySink = createFileDryRunSink({
        outputFile: config.cli.outputPath,
        outputDir: config.cli.dryRunOutputDir,
        printPayload: Boolean(config.cli.json && !config.cli.outputPath),
      });
      const result = await drySink.send(payload);
      if (!config.cli.json && logger) {
        const capParts = summary.quota_pools
          .filter((p) => p.eq_full_5h_usd != null || p.eq_full_weekly_usd != null)
          .map(
            (p) =>
              `${p.pool_key}:$${p.eq_full_5h_usd ?? '?'}/$${p.eq_full_weekly_usd ?? '?'}`
          );
        const capSuffix = capParts.length > 0 ? ` cap=${capParts.join(',')}` : '';
        logger.log(
          `[dry-run] device=${config.deviceId} (${config.deviceLabel}) status=${payload.device.sync_status} hours=${summary.hours} calls=${summary.calls} tokens=${summary.total_tokens} cost=$${summary.cost_usd.toFixed(4)} pools=${summary.quota_pools.length}${capSuffix}${result.written_path ? ` file=${result.written_path}` : ''}`
        );
      }
      return {
        ok: true,
        dryRun: true,
        jitterAppliedMs,
        config,
        summary,
        result,
        payload,
      };
    }

    const sink = createCloudflareWorkerSink({
      endpoint: config.endpoint,
      token: config.token,
      proxy: config.proxy,
      httpClient,
    });

    let response;
    try {
      response = await sink.send(payload);
    } catch (err) {
      writeStateAtomic(config.stateFile, {
        ...(existingState || {}),
        deviceId: config.deviceId,
        lastAttemptAtMs: effectiveNowMs,
        lastError: err.message,
      });
      throw err;
    }

    const nextState = {
      ...(existingState || {}),
      deviceId: config.deviceId,
      lastAttemptAtMs: effectiveNowMs,
      lastSuccessAtMs: effectiveNowMs,
      lastSyncStatus: payload.device.sync_status,
      lastSyncNote: payload.device.sync_note,
      lastHoursUpserted: response.hours_upserted,
      lastPoolsUpdated: response.pools_updated,
      lastError: null,
    };
    writeStateAtomic(config.stateFile, nextState);

    if (logger) {
      logger.log(
        `[sync] ok member=${response.member_id || '?'} device=${config.deviceId} status=${payload.device.sync_status} hours=${response.hours_upserted} models=${response.models_upserted} pools=${(response.pools_updated || []).join(',') || 'none'} cycles_opened=${(response.cycles_opened || []).length}`
      );
    }

    // Run optional background auto-update while the single-instance lock is still held
    const autoUpdate = await maybeRunAutoUpdate({
      config,
      state: nextState,
      collectorRoot: config.collectorRoot,
      nowMs: effectiveNowMs,
      platform: platform ?? config.os,
      homedir: resolvedHome,
      httpClient,
      updaterRunner,
      windowsShell,
      probeRunner,
      allowGitRepo,
      logger,
    });

    return {
      ok: true,
      dryRun: false,
      jitterAppliedMs,
      config,
      summary,
      result: response,
      payload,
      autoUpdate,
    };
  } finally {
    lock.release();
  }
}

async function runDaemon(argv) {
  const { config } = loadConfigWithState({ argv });
  const intervalMs = config.cli.intervalSec * 1000;
  const jitterMs = config.cli.jitterSec * 1000;

  let stopping = false;
  let timer = null;
  let inFlight = null;

  const runTick = async (label) => {
    inFlight = (async () => {
      try {
        await runCollectOnce({ argv, nowMs: Date.now() });
      } catch (err) {
        if (err instanceof LockBusyError) {
          console.warn(`[daemon:${label}] skipped: ${err.message}`);
        } else {
          console.error(`[daemon:${label}] sync failed: ${err.message}`);
        }
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  };

  const scheduleNext = () => {
    if (stopping) return;
    const extraJitter = jitterMs > 0 ? Math.floor(Math.random() * jitterMs) : 0;
    const waitMs = intervalMs + extraJitter;
    timer = setTimeout(async () => {
      timer = null;
      await runTick('tick');
      scheduleNext();
    }, waitMs);
  };

  const handleSignal = async (sig) => {
    if (stopping) return;
    stopping = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    console.log(`[daemon] received ${sig}, performing final flush...`);
    if (inFlight) {
      await inFlight;
    } else {
      await runTick('shutdown-flush');
    }
    process.exit(0);
  };

  process.on('SIGINT', () => handleSignal('SIGINT'));
  process.on('SIGTERM', () => handleSignal('SIGTERM'));

  console.log(
    `[daemon] starting collector v${COLLECTOR_VERSION} (device=${config.deviceId}, interval=${config.cli.intervalSec}s, jitter=0..${config.cli.jitterSec}s, ephemeral=${config.isEphemeral})`
  );
  await runTick('startup');
  scheduleNext();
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
  (async () => {
    try {
      const { config } = loadConfigWithState({ argv });
      if (config.cli.help) {
        printHelp();
        process.exit(0);
      }
      if (config.cli.daemon) {
        await runDaemon(argv);
      } else {
        await runCollectOnce({ argv });
      }
    } catch (err) {
      console.error(`[error] ${err.message}`);
      process.exit(1);
    }
  })();
}
