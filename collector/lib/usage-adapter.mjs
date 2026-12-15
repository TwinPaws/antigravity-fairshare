import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeEmail, QUOTA_STALE_MS } from './config.mjs';
import { resolveModelSeriesKey } from './pricing.mjs';

export { resolveModelSeriesKey };

const DAY_MS = 86400000;
const MAX_BILLING_DURATION_SEC = 600;
const MAX_RECENT_POINTS = 48;
const MIN_RATE_ESTIMATE_USD = 1;
const MAX_RATE_ESTIMATE_USD = 1000000;
const MIN_CALIBRATED_SAMPLES = 5;
const MAX_MODEL_MULTIPLIER_SAMPLES = 10000000;
const MIN_MODEL_MULTIPLIER = 0.1;
const MAX_MODEL_MULTIPLIER = 20;
const BASELINE_MULTIPLIER_TOLERANCE = 0.05;
const MAX_MODEL_MULTIPLIERS = 32;
const SAFE_RATE_SOURCE_REGEX = /^[a-z0-9_-]{1,32}$/;
const SAFE_SERIES_KEY_REGEX = /^[a-z0-9][a-z0-9-]{1,63}$/;
const SAFE_MODEL_LABEL_CHARS_REGEX = /^[A-Za-z0-9 ._()&-]+$/;
const SAFE_MODEL_LABEL_REGEX = /^[A-Za-z0-9 ._()&-]{1,64}$/;

export const STEP_FLAGS = {
  COMPACTION: 1,
  IMAGE_GEN: 2,
  COMPLETE: 4,
  SPEED_ELIGIBLE: 8,
  VISIBLE_TEXT: 16,
  TOOL_CALLS: 32,
  REVERTED: 64,
  FAILED_ATTEMPT: 128,
};

export function nonNegInt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

export function resolveStepQuotaBillingMs(createdAtMs, totalDurationSec) {
  const base = Number(createdAtMs);
  if (!Number.isFinite(base) || base <= 0) return 0;
  const rawDur = Number(totalDurationSec);
  const durSec =
    Number.isFinite(rawDur) && rawDur > 0
      ? Math.min(rawDur, MAX_BILLING_DURATION_SEC)
      : 0;
  return Math.floor(base + Math.round(durSec * 1000));
}

export function isNetworkOrFusePath(filePath) {
  if (!filePath) return false;
  const normalized = String(filePath).replace(/\\/g, '/');
  if (normalized.startsWith('//')) return true; // UNC network path
  if (/^\/content\/drive(\/|$)/i.test(normalized)) return true; // Google Colab Drive FUSE
  if (/^\/gdrive(\/|$)/i.test(normalized)) return true;
  if (/^\/mnt\/(chromeos|wslg|hgfs|share)/i.test(normalized)) return true;
  return false;
}

function isTransientSqliteOpenError(err) {
  const msg = String(err?.message || '').toUpperCase();
  const code = String(err?.code || '').toUpperCase();
  return (
    code === 'EBUSY' ||
    code === 'ERR_SQLITE_ERROR' ||
    msg.includes('SQLITE_BUSY') ||
    msg.includes('SQLITE_LOCKED') ||
    msg.includes('SQLITE_IOERR') ||
    msg.includes('SQLITE_CANTOPEN') ||
    msg.includes('DATABASE IS LOCKED') ||
    msg.includes('EBUSY')
  );
}

const TRANSIENT_SQLITE_READ_RE = /BUSY|LOCKED|IOERR|CANTOPEN|UNABLE TO OPEN|DISK I\/O/i;

export function copySqliteSnapshotToTemp(dbPath) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-family-db-'));
  try {
    const baseName = path.basename(dbPath);
    const destDbPath = path.join(tmpDir, baseName);
    fs.copyFileSync(dbPath, destDbPath);

    const srcWal = `${dbPath}-wal`;
    if (fs.existsSync(srcWal)) {
      try {
        fs.copyFileSync(srcWal, `${destDbPath}-wal`);
      } catch {
        // Sidecar WAL may vanish mid-checkpoint; main DB copy still proceeds
      }
    }

    return { tmpDir, snapshotDbPath: destDbPath };
  } catch (err) {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup
    }
    throw err;
  }
}

export function withReadOnlySqlite(dbPath, { copyDb = false } = {}, fn) {
  const shouldCopyFirst = Boolean(copyDb || isNetworkOrFusePath(dbPath));

  const runOnPath = (targetPath, usedSnapshotCopy) => {
    let db = null;
    try {
      db = new DatabaseSync(targetPath, { readOnly: true });
      return fn(db, { usedSnapshotCopy });
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // Ignore close errors
        }
      }
    }
  };

  const runWithSnapshot = () => {
    let tmpDir = null;
    try {
      const snap = copySqliteSnapshotToTemp(dbPath);
      tmpDir = snap.tmpDir;
      return runOnPath(snap.snapshotDbPath, true);
    } finally {
      if (tmpDir) {
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          // Best-effort temp cleanup
        }
      }
    }
  };

  if (shouldCopyFirst) {
    return runWithSnapshot();
  }

  try {
    return runOnPath(dbPath, false);
  } catch (err) {
    if (isTransientSqliteOpenError(err)) {
      return runWithSnapshot();
    }
    throw err;
  }
}

export function readSchemaVersion(db) {
  try {
    const tableRow = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ledger_meta'")
      .get();
    if (!tableRow) return null;
    const row = db
      .prepare("SELECT value FROM ledger_meta WHERE key = 'schema_version'")
      .get();
    return row ? String(row.value) : null;
  } catch (err) {
    if (TRANSIENT_SQLITE_READ_RE.test(String(err?.message || ''))) {
      throw err;
    }
    return null;
  }
}

export function extractSqliteUsage({
  dbPath,
  allowedAccounts = [],
  effectiveMinMs = 0,
  maxMs = Infinity,
  scanAll = false,
  copyDb = false,
}) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return {
      found: false,
      status: 'missing_db',
      syncNote: 'SQLite ledger not found in configured data directory',
      schemaVersion: null,
      usedSnapshotCopy: false,
      accountMode: 'verified_account',
      steps: [],
      detectedAccounts: [],
      stats: {
        scannedSteps: 0,
        skippedFailed: 0,
        skippedAccount: 0,
        skippedWindow: 0,
        acceptedSteps: 0,
      },
    };
  }

  const allowedSet = new Set(allowedAccounts.map(normalizeEmail).filter(Boolean));

  return withReadOnlySqlite(dbPath, { copyDb }, (db, { usedSnapshotCopy }) => {
    const schemaVersion = readSchemaVersion(db);
    if (schemaVersion !== '1') {
      return {
        found: true,
        status: 'schema_warn',
        syncNote: `Unexpected ledger_meta.schema_version="${schemaVersion ?? 'missing'}" (expected "1")`,
        schemaVersion,
        usedSnapshotCopy,
        accountMode: 'verified_account',
        steps: [],
        detectedAccounts: [],
        stats: {
          scannedSteps: 0,
          skippedFailed: 0,
          skippedAccount: 0,
          skippedWindow: 0,
          acceptedSteps: 0,
        },
      };
    }

    const convMarginMs = Math.max(0, effectiveMinMs - DAY_MS);
    const query = scanAll
      ? `SELECT s.cascade_id, s.pos, s.accounting_json, c.meta_json
         FROM steps s
         INNER JOIN conversations c ON s.cascade_id = c.cascade_id`
      : `SELECT s.cascade_id, s.pos, s.accounting_json, c.meta_json
         FROM steps s
         INNER JOIN conversations c ON s.cascade_id = c.cascade_id
         WHERE c.updated_at_ms >= ? OR c.updated_at_ms = 0`;

    const stmt = db.prepare(query);
    const rows = scanAll ? stmt.all() : stmt.all(convMarginMs);

    const metaAccountCache = new Map();
    const detectedAccountsSet = new Set();
    const learnedResponseModels = new Map();
    const SAFE_LEARNED_MODEL_RE = /^[a-zA-Z0-9._:/-]{2,128}$/;
    const steps = [];
    const stats = {
      scannedSteps: 0,
      skippedFailed: 0,
      skippedAccount: 0,
      skippedWindow: 0,
      acceptedSteps: 0,
    };

    for (const row of rows) {
      stats.scannedSteps += 1;

      let convAccount = metaAccountCache.get(row.cascade_id);
      if (convAccount === undefined) {
        convAccount = '';
        if (typeof row.meta_json === 'string' && row.meta_json.length > 0) {
          try {
            const meta = JSON.parse(row.meta_json);
            convAccount = normalizeEmail(meta?.accountName);
          } catch {
            convAccount = '';
          }
        }
        metaAccountCache.set(row.cascade_id, convAccount);
      }

      let t;
      try {
        t = JSON.parse(row.accounting_json);
      } catch {
        continue;
      }
      if (!Array.isArray(t) || t.length < 15) continue;

      const flags = Number(t[2]) || 0;
      if ((flags & STEP_FLAGS.FAILED_ATTEMPT) !== 0) {
        stats.skippedFailed += 1;
        continue;
      }

      const stepAccountOverride = t.length > 19 ? normalizeEmail(t[19]) : '';
      const owner = stepAccountOverride || convAccount;
      if (owner) {
        detectedAccountsSet.add(owner);
      }

      if (!owner || !allowedSet.has(owner)) {
        stats.skippedAccount += 1;
        continue;
      }

      const billingMs = resolveStepQuotaBillingMs(t[1], t[14]);
      const rawModelKey = typeof t[3] === 'string' ? t[3].trim() : '';
      const rawResponseModel = typeof t[4] === 'string' ? t[4].trim() : '';

      // Learn modelKey -> responseModel mapping from non-failed steps in the local ledger
      // (used as fallback when compaction steps leave responseModel empty for new placeholders)
      if (
        rawModelKey &&
        rawResponseModel &&
        rawModelKey.toLowerCase() !== rawResponseModel.toLowerCase() &&
        SAFE_LEARNED_MODEL_RE.test(rawResponseModel)
      ) {
        const keyLower = rawModelKey.toLowerCase();
        const prev = learnedResponseModels.get(keyLower);
        if (!prev || billingMs >= prev.billingMs) {
          learnedResponseModels.set(keyLower, {
            responseModel: rawResponseModel,
            billingMs,
          });
        }
      }

      if (billingMs <= 0 || billingMs < effectiveMinMs || billingMs > maxMs) {
        stats.skippedWindow += 1;
        continue;
      }

      const inputTokens = nonNegInt(t[9]);
      const cacheReadTokens = nonNegInt(t[10]);
      const outputTokens = nonNegInt(t[11]);
      const thinkingTokens = Math.min(nonNegInt(t[12]), outputTokens);
      const totalTokens = inputTokens + cacheReadTokens + outputTokens;

      steps.push({
        // Internal-only session key for deduplicated hourly session counts; never emitted!
        cascadeId: String(row.cascade_id),
        billingMs,
        flags,
        modelKey: rawModelKey || null,
        responseModel: rawResponseModel || null,
        apiProvider: typeof t[5] === 'string' ? t[5] : null,
        modelDisplayName: typeof t[6] === 'string' ? t[6] : null,
        inputTokens,
        cacheReadTokens,
        outputTokens,
        thinkingTokens,
        totalTokens,
      });
      stats.acceptedSteps += 1;
    }

    // Backfill empty responseModel (e.g., COMPACTION steps) from learned ledger mappings
    if (learnedResponseModels.size > 0) {
      for (const step of steps) {
        if (step.modelKey && !step.responseModel) {
          const learned = learnedResponseModels.get(step.modelKey.toLowerCase());
          if (learned) {
            step.responseModel = learned.responseModel;
          }
        }
      }
    }

    return {
      found: true,
      status: 'ok',
      syncNote: null,
      schemaVersion,
      usedSnapshotCopy,
      accountMode: 'verified_account',
      steps,
      detectedAccounts: Array.from(detectedAccountsSet).sort(),
      stats,
    };
  });
}

function clampPct(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const clamped = Math.max(0, Math.min(100, n));
  return Math.round(clamped * 100) / 100;
}

function parseEpochMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
  }
  const str = String(value).trim();
  if (!str) return null;
  if (/^\d+$/.test(str)) {
    const n = Number(str);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
  }
  const parsed = Date.parse(str);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
}

function canonicalizeQuotaPool(rawKey, rawLabel) {
  const combined = `${rawKey || ''} ${rawLabel || ''}`.toLowerCase();
  if (
    rawKey === 'gemini' ||
    combined.includes('gemini')
  ) {
    return { poolKey: 'gemini', poolFamily: 'Gemini' };
  }
  if (
    rawKey === 'claude_gpt' ||
    rawKey === 'claude-gpt' ||
    combined.includes('claude') ||
    combined.includes('gpt')
  ) {
    return { poolKey: 'claude_gpt', poolFamily: 'Claude & GPT' };
  }
  return null;
}

export function compactRecentPoints(rawPoints, nowMs = Date.now(), maxPoints = MAX_RECENT_POINTS) {
  if (!Array.isArray(rawPoints) || rawPoints.length === 0) return [];
  const cutoffMs = nowMs - DAY_MS;

  // Deduplicate by timestamp (keep latest occurrence) & filter to last 24h
  const byTs = new Map();
  for (const pt of rawPoints) {
    if (!Array.isArray(pt) || pt.length < 3) continue;
    const ts = parseEpochMs(pt[0]);
    if (ts === null || ts < cutoffMs || ts > nowMs + 300000) continue;
    const rem5h = clampPct(pt[1]);
    const remWeekly = clampPct(pt[2]);
    byTs.set(ts, [ts, rem5h, remWeekly]);
  }

  const sorted = Array.from(byTs.values()).sort((a, b) => a[0] - b[0]);
  if (maxPoints <= 0) return [];
  if (maxPoints === 1) return sorted.length > 0 ? [sorted[sorted.length - 1]] : [];
  if (sorted.length <= maxPoints) {
    return sorted;
  }

  // Always preserve first, last, and any bonus-reset upward jump (>= 5% in remWeeklyPct) + its predecessor
  const keepIndices = new Set([0, sorted.length - 1]);
  const followUpCandidates = [];
  const snapBackCandidates = [];

  for (let i = 1; i < sorted.length; i += 1) {
    const prevWk = sorted[i - 1][2];
    const currWk = sorted[i][2];
    if (prevWk === null || currWk === null) continue;
    const delta = currWk - prevWk;
    if (delta >= 5) {
      keepIndices.add(i - 1);
      keepIndices.add(i);
      if (i + 1 < sorted.length) {
        followUpCandidates.push(i + 1);
      }
    } else if (delta <= -15) {
      snapBackCandidates.push(i - 1, i);
    }
  }

  if (keepIndices.size > maxPoints) {
    // Prioritize endpoints + most recent jump points if an abnormal stream had >24 jumps in 24h
    const jumpOnly = Array.from(keepIndices)
      .filter((idx) => idx !== 0 && idx !== sorted.length - 1)
      .sort((a, b) => a - b);
    const trimmedJumps = maxPoints > 2 ? jumpOnly.slice(-(maxPoints - 2)) : [];
    const finalIndices = new Set([0, sorted.length - 1, ...trimmedJumps]);
    return Array.from(finalIndices)
      .sort((a, b) => a - b)
      .map((idx) => sorted[idx]);
  }

  // Reserve a floor for uniform spacing so noisy oscillations cannot starve the 24h curve
  const spacingReserve = Math.min(8, Math.floor(maxPoints / 4));
  const followUpLimit = Math.max(keepIndices.size, maxPoints - spacingReserve);

  // Preserve immediate post-jump follow-ups first, then sharp downward snap-backs (newest first)
  for (let j = followUpCandidates.length - 1; j >= 0 && keepIndices.size < followUpLimit; j -= 1) {
    keepIndices.add(followUpCandidates[j]);
  }
  for (let j = snapBackCandidates.length - 1; j >= 0 && keepIndices.size < followUpLimit; j -= 1) {
    keepIndices.add(snapBackCandidates[j]);
  }

  // Fill remaining slots evenly across the full array
  const remainingBudget = maxPoints - keepIndices.size;
  if (remainingBudget > 0) {
    const step = (sorted.length - 1) / (remainingBudget + 1);
    for (let k = 1; k <= remainingBudget; k += 1) {
      let idx = Math.round(k * step);
      while (idx < sorted.length && keepIndices.has(idx)) {
        idx += 1;
      }
      if (idx < sorted.length) {
        keepIndices.add(idx);
      }
    }
  }

  return Array.from(keepIndices)
    .sort((a, b) => a - b)
    .map((idx) => sorted[idx]);
}

function parseBoundedPositiveNumber(value, min, max, decimals = 4) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return null;
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  const factor = 10 ** decimals;
  return Math.round(n * factor) / factor;
}

function parsePositiveRate(value, decimals = 6) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return null;
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > MAX_RATE_ESTIMATE_USD) return null;
  const factor = 10 ** decimals;
  return Math.round(n * factor) / factor;
}

function sanitizeRateSource(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return SAFE_RATE_SOURCE_REGEX.test(normalized) ? normalized : null;
}

function parseRawFiniteMultiplier(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return null;
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < MIN_MODEL_MULTIPLIER || n > MAX_MODEL_MULTIPLIER) {
    return null;
  }
  return n;
}

function sanitizeModelLabel(value) {
  if (typeof value !== 'string') return null;
  const collapsed = value.trim().replace(/\s+/g, ' ');
  if (!collapsed || !SAFE_MODEL_LABEL_CHARS_REGEX.test(collapsed)) return null;
  const clipped = collapsed.slice(0, 64).trim();
  return SAFE_MODEL_LABEL_REGEX.test(clipped) ? clipped : null;
}

export function normalizeRateEstimate(rawRe) {
  if (!rawRe || typeof rawRe !== 'object' || Array.isArray(rawRe)) return null;

  // Backward compatibility: legacy snapshots without a `models` field keep top-level extraction
  if (rawRe.models === undefined) {
    const rawSource5h = sanitizeRateSource(rawRe.source5h);
    const rawSourceWeekly = sanitizeRateSource(rawRe.sourceWeekly);
    const rawSamples5h = nonNegInt(rawRe.samples5h);
    const rawSamplesWeekly = nonNegInt(rawRe.samplesWeekly);

    const rawEq5h = parseBoundedPositiveNumber(
      rawRe.eqFull5hUsd,
      MIN_RATE_ESTIMATE_USD,
      MAX_RATE_ESTIMATE_USD,
      4
    );
    const rawEqWeekly = parseBoundedPositiveNumber(
      rawRe.eqFullWeeklyUsd,
      MIN_RATE_ESTIMATE_USD,
      MAX_RATE_ESTIMATE_USD,
      4
    );

    const has5h =
      rawEq5h !== null &&
      (rawSource5h === 'calibrated' || rawSamples5h >= MIN_CALIBRATED_SAMPLES);
    const hasWeekly =
      rawEqWeekly !== null &&
      (rawSourceWeekly === 'calibrated' || rawSamplesWeekly >= MIN_CALIBRATED_SAMPLES);

    if (!has5h && !hasWeekly) return null;

    return {
      eq_full_5h_usd: has5h ? rawEq5h : null,
      eq_full_weekly_usd: hasWeekly ? rawEqWeekly : null,
      rate_5h_pct_per_usd: has5h ? parsePositiveRate(rawRe.rate5hPctPerUsd, 6) : null,
      rate_weekly_pct_per_usd: hasWeekly ? parsePositiveRate(rawRe.rateWeeklyPctPerUsd, 6) : null,
      samples_5h: has5h ? rawSamples5h : null,
      samples_weekly: hasWeekly ? rawSamplesWeekly : null,
      source_5h: has5h ? rawSource5h : null,
      source_weekly: hasWeekly ? rawSourceWeekly : null,
    };
  }

  // Modern snapshots with `models`: never trust top-level eqFull*Usd (which fluctuates with last-used model)
  if (!Array.isArray(rawRe.models) || rawRe.models.length === 0) {
    return null;
  }

  // (a) Extract per-model multipliers only when >= 2 rows carry a valid finite multiplier in [0.1, 20]
  const validMultiplierRows = [];
  for (const m of rawRe.models) {
    if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
    const rawMult = parseRawFiniteMultiplier(m.multiplier);
    if (rawMult === null) continue;
    const rawModelName = m.model ?? m.modelLabel ?? m.label ?? m.modelName ?? m.modelId;
    const modelLabel = sanitizeModelLabel(rawModelName);
    if (!modelLabel) continue;
    const seriesKey = resolveModelSeriesKey(modelLabel);
    if (!SAFE_SERIES_KEY_REGEX.test(seriesKey)) continue;
    validMultiplierRows.push({
      row: m,
      rawMult,
      seriesKey,
      modelLabel,
    });
  }

  let modelMultipliers = [];
  if (validMultiplierRows.length >= 2) {
    const bySeries = new Map();
    for (const entry of validMultiplierRows) {
      const samples = nonNegInt(entry.row.samples);
      if (samples < MIN_CALIBRATED_SAMPLES || samples > MAX_MODEL_MULTIPLIER_SAMPLES) continue;
      const multiplier = Math.round(entry.rawMult * 100) / 100;
      const prev = bySeries.get(entry.seriesKey);
      if (!prev || samples > prev.samples) {
        bySeries.set(entry.seriesKey, {
          series_key: entry.seriesKey,
          model_label: entry.modelLabel,
          multiplier,
          samples,
        });
      }
    }
    modelMultipliers = Array.from(bySeries.values())
      .sort((a, b) => (a.series_key < b.series_key ? -1 : a.series_key > b.series_key ? 1 : 0))
      .slice(0, MAX_MODEL_MULTIPLIERS);
  }

  // (b) Pool-level 1x baseline eq_full_5h_usd / eq_full_weekly_usd:
  // only from rows with |multiplier - 1| <= 0.05 and samples >= 5 (pick highest samples per window)
  let best5h = null;
  let bestWeekly = null;
  for (const m of rawRe.models) {
    if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
    const rawMult = parseRawFiniteMultiplier(m.multiplier);
    if (rawMult === null || Math.abs(rawMult - 1) > BASELINE_MULTIPLIER_TOLERANCE) continue;
    const samples = nonNegInt(m.samples);
    if (samples < MIN_CALIBRATED_SAMPLES) continue;

    const eq5h = parseBoundedPositiveNumber(
      m.eqFull5hUsd,
      MIN_RATE_ESTIMATE_USD,
      MAX_RATE_ESTIMATE_USD,
      4
    );
    if (eq5h !== null && (!best5h || samples > best5h.samples)) {
      best5h = {
        eqUsd: eq5h,
        samples,
        rate: parsePositiveRate(m.rate5hPctPerUsd, 6) ?? parsePositiveRate(100 / eq5h, 6),
      };
    }

    const eqWeekly = parseBoundedPositiveNumber(
      m.eqFullWeeklyUsd,
      MIN_RATE_ESTIMATE_USD,
      MAX_RATE_ESTIMATE_USD,
      4
    );
    if (eqWeekly !== null && (!bestWeekly || samples > bestWeekly.samples)) {
      bestWeekly = {
        eqUsd: eqWeekly,
        samples,
        rate: parsePositiveRate(m.rateWeeklyPctPerUsd, 6) ?? parsePositiveRate(100 / eqWeekly, 6),
      };
    }
  }

  const has5h = best5h !== null;
  const hasWeekly = bestWeekly !== null;

  if (!has5h && !hasWeekly && modelMultipliers.length === 0) return null;

  const result = {
    eq_full_5h_usd: has5h ? best5h.eqUsd : null,
    eq_full_weekly_usd: hasWeekly ? bestWeekly.eqUsd : null,
    rate_5h_pct_per_usd: has5h ? best5h.rate : null,
    rate_weekly_pct_per_usd: hasWeekly ? bestWeekly.rate : null,
    samples_5h: has5h ? best5h.samples : null,
    samples_weekly: hasWeekly ? bestWeekly.samples : null,
    source_5h: has5h ? 'calibrated' : null,
    source_weekly: hasWeekly ? 'calibrated' : null,
  };
  if (modelMultipliers.length > 0) {
    result.model_multipliers = modelMultipliers;
  }
  return result;
}

export function extractCliStatusRateEstimates({
  cliStatusSnapshotPath,
  nowMs = Date.now(),
  allowedSet = null,
  maxNonAllowedUpdatedAtMs = -1,
  latestPoolsByKey = null,
} = {}) {
  const byPool = new Map();
  if (!cliStatusSnapshotPath || !fs.existsSync(cliStatusSnapshotPath)) {
    return byPool;
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(cliStatusSnapshotPath, 'utf8'));
  } catch {
    return byPool;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return byPool;
  }

  const activeEmail = normalizeEmail(
    parsed.activeConversation?.email ??
      parsed.activeConversation?.accountName ??
      parsed.accountName ??
      parsed.email
  );
  if (activeEmail && allowedSet instanceof Set && !allowedSet.has(activeEmail)) {
    return byPool;
  }

  const quotas = parsed.quotas;
  if (!quotas || typeof quotas !== 'object') {
    return byPool;
  }

  const meta = quotas.meta;
  if (!meta || typeof meta !== 'object') {
    return byPool;
  }

  if (meta.isStale !== false || Boolean(meta.refreshFailed)) {
    return byPool;
  }

  const fetchedAtMs = parseEpochMs(meta.fetchedAtMs);
  if (fetchedAtMs === null || nowMs - fetchedAtMs > QUOTA_STALE_MS) {
    return byPool;
  }

  if (maxNonAllowedUpdatedAtMs > 0 && fetchedAtMs <= maxNonAllowedUpdatedAtMs) {
    return byPool;
  }

  if (!Array.isArray(quotas.pools)) {
    return byPool;
  }

  for (const pool of quotas.pools) {
    if (!pool || typeof pool !== 'object') continue;
    const canonical = canonicalizeQuotaPool(pool.poolKey, pool.poolLabel || pool.family);
    if (!canonical) continue;

    const expectedPool =
      latestPoolsByKey instanceof Map ? latestPoolsByKey.get(canonical.poolKey) : null;
    if (expectedPool) {
      const cliRem5h = clampPct(pool.remainingPct ?? pool.remaining_5h_pct);
      const cliRemWk = clampPct(pool.weeklyRemainingPct ?? pool.remaining_weekly_pct);
      if (
        cliRem5h !== null &&
        expectedPool.remainingPct !== null &&
        Math.abs(cliRem5h - expectedPool.remainingPct) > 2
      ) {
        continue;
      }
      if (
        cliRemWk !== null &&
        expectedPool.weeklyRemainingPct !== null &&
        Math.abs(cliRemWk - expectedPool.weeklyRemainingPct) > 2
      ) {
        continue;
      }
    }

    const normalized = normalizeRateEstimate(pool.rateEstimate);
    if (normalized) {
      byPool.set(canonical.poolKey, normalized);
    }
  }

  return byPool;
}

export function extractQuotaSnapshot({
  quotaHistoryPath,
  cliStatusSnapshotPath,
  allowedAccounts = [],
  nowMs = Date.now(),
} = {}) {
  if (!quotaHistoryPath || !fs.existsSync(quotaHistoryPath)) {
    return {
      found: false,
      snapshot: null,
      detectedAccounts: [],
      matchedAccountCount: 0,
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(quotaHistoryPath, 'utf8'));
  } catch {
    return {
      found: true,
      snapshot: null,
      detectedAccounts: [],
      matchedAccountCount: 0,
      parseError: true,
    };
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    parsed.schemaVersion !== 1 ||
    !parsed.accounts ||
    typeof parsed.accounts !== 'object'
  ) {
    return {
      found: true,
      snapshot: null,
      detectedAccounts: [],
      matchedAccountCount: 0,
      schemaMismatch: true,
    };
  }

  const allowedSet = new Set(allowedAccounts.map(normalizeEmail).filter(Boolean));
  const detectedAccounts = [];
  let bestAcct = null;
  let bestScore = -1;
  let matchedAccountCount = 0;
  let maxAllowedUpdatedAtMs = -1;
  let maxNonAllowedUpdatedAtMs = -1;

  for (const [rawEmail, acct] of Object.entries(parsed.accounts)) {
    const email = normalizeEmail(rawEmail);
    if (email) {
      detectedAccounts.push(email);
    }
    if (!acct || typeof acct !== 'object') continue;

    const updatedAtMs = parseEpochMs(acct.updatedAtMs) || 0;
    const fetchedAtMs = parseEpochMs(acct.latestSnapshot?.fetchedAt) || 0;
    const score = Math.max(updatedAtMs, fetchedAtMs);

    if (!email || !allowedSet.has(email)) {
      if (score > maxNonAllowedUpdatedAtMs) {
        maxNonAllowedUpdatedAtMs = score;
      }
      continue;
    }

    matchedAccountCount += 1;
    if (score > maxAllowedUpdatedAtMs) {
      maxAllowedUpdatedAtMs = score;
    }
    if (score >= bestScore) {
      bestScore = score;
      bestAcct = acct;
    }
  }

  // Anti-contamination guard: only trust cli-status-snapshot.json when the most
  // recently updated account in account_quota_history.json strictly belongs to allowedAccounts.
  const isMostRecentAccountAllowed =
    maxAllowedUpdatedAtMs > 0 && maxAllowedUpdatedAtMs > maxNonAllowedUpdatedAtMs;

  if (!bestAcct) {
    return {
      found: true,
      snapshot: null,
      detectedAccounts: detectedAccounts.sort(),
      matchedAccountCount: 0,
    };
  }

  const latest = bestAcct.latestSnapshot && typeof bestAcct.latestSnapshot === 'object'
    ? bestAcct.latestSnapshot
    : null;
  const historyPools = bestAcct.pools && typeof bestAcct.pools === 'object'
    ? bestAcct.pools
    : {};

  const poolMap = new Map();

  // Seed from acct.pools (history + reset timestamps + points)
  for (const [labelKey, pData] of Object.entries(historyPools)) {
    if (!pData || typeof pData !== 'object') continue;
    const canonical = canonicalizeQuotaPool(pData.poolKey, pData.label || labelKey);
    if (!canonical) continue;

    const recentPoints = compactRecentPoints(pData.points, nowMs);
    const lastPt = recentPoints.length > 0 ? recentPoints[recentPoints.length - 1] : null;
    poolMap.set(canonical.poolKey, {
      pool_key: canonical.poolKey,
      pool_family: canonical.poolFamily,
      remaining_5h_pct: lastPt ? lastPt[1] : null,
      reset_5h_ms: parseEpochMs(pData.reset5hMs ?? pData.resetTime),
      remaining_weekly_pct: lastPt ? lastPt[2] : null,
      reset_weekly_ms: parseEpochMs(pData.resetWeeklyMs ?? pData.weeklyResetTime),
      recent_points: recentPoints,
    });
  }

  // Prefer latestSnapshot.pools values merged with history reset timestamps/points
  if (Array.isArray(latest?.pools)) {
    for (const lp of latest.pools) {
      if (!lp || typeof lp !== 'object') continue;
      const canonical = canonicalizeQuotaPool(lp.poolKey, lp.poolLabel);
      if (!canonical) continue;

      const existing = poolMap.get(canonical.poolKey) || {
        pool_key: canonical.poolKey,
        pool_family: canonical.poolFamily,
        remaining_5h_pct: null,
        reset_5h_ms: null,
        remaining_weekly_pct: null,
        reset_weekly_ms: null,
        recent_points: [],
      };

      const rem5h = clampPct(lp.remainingPct);
      const remWk = clampPct(lp.weeklyRemainingPct);
      const reset5h = parseEpochMs(lp.reset5hMs ?? lp.resetTime);
      const resetWk = parseEpochMs(lp.resetWeeklyMs ?? lp.weeklyResetTime);

      poolMap.set(canonical.poolKey, {
        pool_key: canonical.poolKey,
        pool_family: canonical.poolFamily,
        remaining_5h_pct: rem5h !== null ? rem5h : existing.remaining_5h_pct,
        reset_5h_ms: reset5h !== null ? reset5h : existing.reset_5h_ms,
        remaining_weekly_pct: remWk !== null ? remWk : existing.remaining_weekly_pct,
        reset_weekly_ms: resetWk !== null ? resetWk : existing.reset_weekly_ms,
        recent_points: existing.recent_points,
      });
    }
  }

  // Derive expected pool percentages from the merged poolMap (covering both latestSnapshot.pools and pools[].points)
  const latestPoolsByKey = new Map();
  for (const [poolKey, poolData] of poolMap.entries()) {
    latestPoolsByKey.set(poolKey, {
      remainingPct: poolData.remaining_5h_pct,
      weeklyRemainingPct: poolData.remaining_weekly_pct,
    });
  }

  const resolvedCliStatusPath =
    cliStatusSnapshotPath === undefined
      ? path.join(path.dirname(quotaHistoryPath), 'cli-status-snapshot.json')
      : cliStatusSnapshotPath;

  const rateEstimatesByPool = isMostRecentAccountAllowed
    ? extractCliStatusRateEstimates({
        cliStatusSnapshotPath: resolvedCliStatusPath,
        nowMs,
        allowedSet,
        maxNonAllowedUpdatedAtMs,
        latestPoolsByKey,
      })
    : new Map();

  const orderedPools = ['gemini', 'claude_gpt']
    .map((k) => {
      const pool = poolMap.get(k);
      if (!pool) return null;
      const rateEstimate = rateEstimatesByPool.get(k);
      return rateEstimate ? { ...pool, rate_estimate: rateEstimate } : pool;
    })
    .filter(Boolean);

  const observedAtMs = Math.max(
    0,
    Math.floor(
      Math.max(
        parseEpochMs(bestAcct.updatedAtMs) || 0,
        parseEpochMs(latest?.fetchedAt) || 0
      )
    )
  );
  const isStale = observedAtMs <= 0 || nowMs - observedAtMs > QUOTA_STALE_MS;

  const tier = {
    tier_id: typeof latest?.tierId === 'string' ? latest.tierId : null,
    tier_name: typeof latest?.tierName === 'string' ? latest.tierName : null,
    tier_multiplier:
      Number.isFinite(Number(latest?.tierMultiplier)) && latest?.tierMultiplier !== null
        ? Number(latest.tierMultiplier)
        : null,
    plan_name: typeof latest?.planName === 'string' ? latest.planName : null,
  };

  return {
    found: true,
    detectedAccounts: detectedAccounts.sort(),
    matchedAccountCount,
    snapshot: {
      observed_at_ms: observedAtMs,
      is_stale: isStale,
      tier,
      pools: orderedPools,
    },
  };
}

function findCliUsageScript(pluginDir) {
  if (!pluginDir) return null;
  const candidates = [
    path.join(pluginDir, 'cli-usage.mjs'),
    path.join(pluginDir, 'bin', 'cli-usage.mjs'),
    path.join(pluginDir, 'backend', 'cli', 'cli-usage.mjs'),
    path.join(pluginDir, 'scripts', 'cli-usage.mjs'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function parseCliOverviewToSteps(parsed, { nowMs, effectiveMinMs }) {
  const steps = [];
  if (!parsed || typeof parsed !== 'object') return steps;

  const pushModelRecord = (modelKey, rec, anchorMs, idx) => {
    if (!rec || typeof rec !== 'object') return;
    if (anchorMs < effectiveMinMs) return;
    const calls = Math.max(1, nonNegInt(rec.calls ?? rec.requests ?? rec.steps ?? 1));
    const inputTokens = nonNegInt(rec.inputTokens ?? rec.input_tokens ?? rec.input);
    const cacheReadTokens = nonNegInt(rec.cacheReadTokens ?? rec.cache_read_tokens ?? rec.cacheRead ?? rec.cache);
    const outputTokens = nonNegInt(rec.outputTokens ?? rec.output_tokens ?? rec.output);
    const thinkingTokens = Math.min(
      nonNegInt(rec.thinkingTokens ?? rec.thinking_tokens ?? rec.thinking),
      outputTokens
    );
    const totalTokens = inputTokens + cacheReadTokens + outputTokens;
    if (totalTokens === 0 && nonNegInt(rec.calls ?? rec.requests ?? rec.steps) === 0) return;

    steps.push({
      cascadeId: `cli-fallback-${anchorMs}-${idx}`,
      billingMs: anchorMs,
      flags: 0,
      modelKey: String(modelKey || rec.modelId || rec.model || 'unknown'),
      responseModel: null,
      apiProvider: null,
      modelDisplayName: rec.short || rec.modelShort || null,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      thinkingTokens,
      totalTokens,
      callsOverride: calls,
    });
  };

  // Shape 1: parsed.days[] with per-day models (entries missing a valid YYYY-MM-DD date are skipped)
  if (Array.isArray(parsed.days)) {
    let idx = 0;
    let skippedUndated = false;
    for (const day of parsed.days) {
      if (!day || typeof day !== 'object') continue;
      const dateStr = day.date || day.day || day.report_date;
      if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
        skippedUndated = true;
        continue;
      }
      const anchorMs = Date.parse(`${dateStr}T12:00:00+08:00`);
      if (!Number.isFinite(anchorMs)) {
        skippedUndated = true;
        continue;
      }
      if (Array.isArray(day.models)) {
        for (const m of day.models) {
          pushModelRecord(m.modelId || m.model || m.key, m, anchorMs, idx++);
        }
      } else if (day.byModel && typeof day.byModel === 'object') {
        for (const [k, m] of Object.entries(day.byModel)) {
          pushModelRecord(k, m, anchorMs, idx++);
        }
      }
    }
    return { steps, undatedUnsupported: steps.length === 0 && skippedUndated };
  }

  // Shape 2: undated cumulative models[] or byModel{} -> unsupported (would multiply usage every sync)
  const hasUndatedModels =
    (Array.isArray(parsed.models) && parsed.models.length > 0) ||
    (parsed.byModel && typeof parsed.byModel === 'object' && Object.keys(parsed.byModel).length > 0);
  if (hasUndatedModels) {
    return { steps: [], undatedUnsupported: true };
  }

  return { steps: [], undatedUnsupported: false };
}

export function extractCliFallbackUsage({
  pluginDir,
  nowMs = Date.now(),
  effectiveMinMs = 0,
  cliRunner = null,
} = {}) {
  const scriptPath = findCliUsageScript(pluginDir);

  if (!scriptPath && !cliRunner) {
    return {
      found: false,
      status: 'cli_fallback',
      syncNote: 'SQLite ledger absent and cli-usage.mjs not found; sending empty fallback heartbeat',
      schemaVersion: null,
      usedSnapshotCopy: false,
      accountMode: 'assumed_single_account',
      steps: [],
      detectedAccounts: [],
      stats: { scannedSteps: 0, skippedFailed: 0, skippedAccount: 0, skippedWindow: 0, acceptedSteps: 0 },
    };
  }

  try {
    const stdout = cliRunner
      ? cliRunner(scriptPath)
      : execFileSync(process.execPath, [scriptPath, 'overview', '--json'], {
          encoding: 'utf8',
          timeout: 15000,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
    const parsed = typeof stdout === 'string' ? JSON.parse(stdout) : stdout;
    const { steps, undatedUnsupported } = parseCliOverviewToSteps(parsed, { nowMs, effectiveMinMs });
    return {
      found: true,
      status: 'cli_fallback',
      syncNote: undatedUnsupported
        ? 'cli-usage.mjs returned undated cumulative totals (unsupported; skipped)'
        : steps.length > 0
          ? 'Collected via cli-usage.mjs fallback (single-account mode)'
          : 'cli-usage.mjs returned no usage records in window',
      schemaVersion: null,
      usedSnapshotCopy: false,
      accountMode: 'assumed_single_account',
      steps,
      detectedAccounts: [],
      stats: {
        scannedSteps: steps.length,
        skippedFailed: 0,
        skippedAccount: 0,
        skippedWindow: 0,
        acceptedSteps: steps.length,
      },
    };
  } catch (err) {
    return {
      found: false,
      status: 'cli_fallback',
      syncNote: `cli-usage.mjs fallback failed (${err.code || 'exec_error'})`,
      schemaVersion: null,
      usedSnapshotCopy: false,
      accountMode: 'assumed_single_account',
      steps: [],
      detectedAccounts: [],
      stats: { scannedSteps: 0, skippedFailed: 0, skippedAccount: 0, skippedWindow: 0, acceptedSteps: 0 },
    };
  }
}

export function collectUsageAndQuota({
  source = 'auto',
  dbPath,
  quotaHistoryPath,
  cliStatusSnapshotPath,
  pluginDir,
  allowedAccounts = [],
  effectiveMinMs = 0,
  maxMs = Infinity,
  scanAll = false,
  copyDb = false,
  nowMs = Date.now(),
  cliRunner = null,
}) {
  const dbExists = Boolean(dbPath && fs.existsSync(dbPath));
  let usageResult;

  if (source === 'cli-fallback') {
    usageResult = extractCliFallbackUsage({ pluginDir, nowMs, effectiveMinMs, cliRunner });
  } else if (source === 'sqlite') {
    usageResult = extractSqliteUsage({
      dbPath,
      allowedAccounts,
      effectiveMinMs,
      maxMs,
      scanAll,
      copyDb,
    });
  } else {
    // auto: always prefer sqlite when present, gracefully fall back to cli-fallback when absent
    if (dbExists) {
      usageResult = extractSqliteUsage({
        dbPath,
        allowedAccounts,
        effectiveMinMs,
        maxMs,
        scanAll,
        copyDb,
      });
    } else {
      usageResult = extractCliFallbackUsage({ pluginDir, nowMs, effectiveMinMs, cliRunner });
    }
  }

  const quotaResult = extractQuotaSnapshot({
    quotaHistoryPath,
    cliStatusSnapshotPath,
    allowedAccounts,
    nowMs,
  });

  // Derive final sync_status per schema.sql CHECK constraint:
  // ('ok', 'stale_quota', 'schema_warn', 'cli_fallback')
  let syncStatus = 'ok';
  let syncNote = usageResult.syncNote || null;

  if (usageResult.status === 'schema_warn') {
    syncStatus = 'schema_warn';
  } else if (usageResult.status === 'cli_fallback') {
    syncStatus = 'cli_fallback';
  } else if (usageResult.status === 'missing_db') {
    syncStatus = 'schema_warn';
  } else if (quotaResult.snapshot?.is_stale) {
    syncStatus = 'stale_quota';
    syncNote = syncNote || 'Quota snapshot is older than 6 hours';
  }

  return {
    usage: usageResult,
    quota: quotaResult,
    syncStatus,
    syncNote,
    accountMode: usageResult.accountMode,
  };
}
