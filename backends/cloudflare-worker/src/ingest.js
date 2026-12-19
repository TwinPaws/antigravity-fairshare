import { authenticateMember } from './auth.js';
import { evaluateAutoCycleTransition } from './cycles.js';
import {
  DEFAULT_POOL_CAPACITIES,
  HOUR_MS,
  MAX_CLOCK_SKEW_MS,
  MODEL_MULTIPLIER_WINDOW_MS,
  MODEL_POOL_KEYS,
  POOL_FAMILY_MAP,
  QUOTA_POOL_KEYS,
  QUOTA_STALE_MS,
  SCHEMA_VERSION,
  SERIES_KEY_RE,
  computeMedian,
  errorResponse,
  floorHourMs,
  isNonNegFinite,
  isNonNegInt,
  isValidCapacityUsd,
  isValidModelMultiplier,
  jsonResponse,
  loadAppSettings,
  readJsonBody,
  resolveModelSeriesKey,
  roundTo,
} from './utils.js';

const DEVICE_ID_RE = /^[a-zA-Z0-9._-]{3,64}$/;
const REPORT_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const BUCKET_HOUR_RE = /^\d{4}-\d{2}-\d{2} \d{2}:00$/;
const VALID_OS = new Set(['win32', 'darwin', 'linux']);
const VALID_ACCOUNT_MODES = new Set(['verified_account', 'assumed_single_account']);
const VALID_SYNC_STATUSES = new Set(['ok', 'stale_quota', 'schema_warn', 'cli_fallback']);
const MAX_HOURLY_ENTRIES = 744; // 31 days * 24h
const MAX_RECENT_POINTS = 100;
const MAX_MODEL_MULTIPLIERS = 32;
const MIN_MULTIPLIER_SAMPLES = 5;
const BATCH_STMT_CHUNK_LIMIT = 450;
const FLOAT_EPSILON = 1e-12;
const MODEL_MULTIPLIER_HEARTBEAT_MS = 6 * HOUR_MS;

function numbersEqual(a, b) {
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;
  return Math.abs(Number(a) - Number(b)) <= FLOAT_EPSILON;
}

function nullableValuesEqual(a, b) {
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;
  return a === b;
}

function hourlyUsageUnchanged(existing, incoming) {
  if (!existing) return false;
  return (
    existing.bucket_hour === incoming.bucket_hour &&
    existing.report_date === incoming.report_date &&
    Number(existing.calls) === incoming.totals.calls &&
    Number(existing.sessions) === incoming.totals.sessions &&
    Number(existing.input_tokens) === incoming.totals.input_tokens &&
    Number(existing.cache_read_tokens) === incoming.totals.cache_read_tokens &&
    Number(existing.output_tokens) === incoming.totals.output_tokens &&
    Number(existing.thinking_tokens) === incoming.totals.thinking_tokens &&
    Number(existing.total_tokens) === incoming.totals.total_tokens &&
    numbersEqual(existing.cost_usd, incoming.totals.cost_usd) &&
    numbersEqual(existing.saved_cost_usd, incoming.totals.saved_cost_usd) &&
    Number(existing.unpriced_calls) === incoming.totals.unpriced_calls
  );
}

function hourlyModelUnchanged(existing, bucketHour, reportDate, incomingModel) {
  if (!existing) return false;
  return (
    existing.bucket_hour === bucketHour &&
    existing.report_date === reportDate &&
    existing.model_short === incomingModel.model_short &&
    existing.pool_key === incomingModel.pool_key &&
    Number(existing.calls) === incomingModel.calls &&
    Number(existing.input_tokens) === incomingModel.input_tokens &&
    Number(existing.cache_read_tokens) === incomingModel.cache_read_tokens &&
    Number(existing.output_tokens) === incomingModel.output_tokens &&
    Number(existing.thinking_tokens) === incomingModel.thinking_tokens &&
    Number(existing.total_tokens) === incomingModel.total_tokens &&
    numbersEqual(existing.cost_usd, incomingModel.cost_usd) &&
    numbersEqual(existing.saved_cost_usd, incomingModel.saved_cost_usd) &&
    Number(existing.unpriced_calls) === incomingModel.unpriced_calls
  );
}

function quotaSnapshotRowUnchanged(existing, incoming, { includeMember = false } = {}) {
  if (!existing) return false;
  return (
    existing.pool_family === incoming.pool_family &&
    numbersEqual(existing.remaining_5h_pct, incoming.remaining_5h_pct) &&
    nullableValuesEqual(
      existing.reset_5h_ms == null ? null : Number(existing.reset_5h_ms),
      incoming.reset_5h_ms,
    ) &&
    numbersEqual(existing.remaining_weekly_pct, incoming.remaining_weekly_pct) &&
    nullableValuesEqual(
      existing.reset_weekly_ms == null ? null : Number(existing.reset_weekly_ms),
      incoming.reset_weekly_ms,
    ) &&
    nullableValuesEqual(existing.tier_id, incoming.tier_id) &&
    nullableValuesEqual(existing.tier_name, incoming.tier_name) &&
    numbersEqual(existing.tier_multiplier, incoming.tier_multiplier) &&
    nullableValuesEqual(existing.plan_name, incoming.plan_name) &&
    Number(existing.is_stale) === incoming.is_stale &&
    Number(existing.observed_at_ms) === incoming.observed_at_ms &&
    existing.reported_by_device === incoming.reported_by_device &&
    (!includeMember || existing.reported_by_member === incoming.reported_by_member)
  );
}

/**
 * Clean v2 alert / webhook extension point (no-op in v1).
 */
export async function afterIngestHook(_env, _ctx, _summary) {
  // Intentionally a no-op in v1; future versions can dispatch webhook/Telegram alerts here.
}

function validatePct(val, fieldName) {
  if (val === null || val === undefined) return { ok: true, value: null };
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0 || val > 100) {
    return { ok: false, error: `${fieldName} must be null or a number between 0 and 100` };
  }
  return { ok: true, value: val };
}

function validateNullableEpochMs(val, fieldName) {
  if (val === null || val === undefined || val === 0) return { ok: true, value: null };
  if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 0) {
    return { ok: false, error: `${fieldName} must be null or a non-negative integer epoch ms` };
  }
  return { ok: true, value: val };
}

function normalizeModelMultipliers(rawList) {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const limit = Math.min(rawList.length, MAX_MODEL_MULTIPLIERS);
  const bySeries = new Map();

  for (let i = 0; i < limit; i += 1) {
    const item = rawList[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    if (!isValidModelMultiplier(item.multiplier)) continue;
    if (!isNonNegInt(item.samples) || item.samples < MIN_MULTIPLIER_SAMPLES) continue;

    const rawSeriesInput =
      typeof item.series_key === 'string' && item.series_key.trim().length > 0
        ? item.series_key
        : typeof item.model_label === 'string'
          ? item.model_label
          : '';
    const seriesKey = resolveModelSeriesKey(rawSeriesInput);
    if (!seriesKey || !SERIES_KEY_RE.test(seriesKey)) continue;

    const modelLabel =
      typeof item.model_label === 'string' && item.model_label.trim().length > 0
        ? item.model_label.trim().slice(0, 64)
        : seriesKey;

    const entry = {
      series_key: seriesKey,
      model_label: modelLabel,
      multiplier: roundTo(item.multiplier, 2),
      samples: item.samples,
    };

    const existing = bySeries.get(seriesKey);
    if (!existing || entry.samples > existing.samples) {
      bySeries.set(seriesKey, entry);
    }
  }

  return [...bySeries.values()].sort((a, b) => a.series_key.localeCompare(b.series_key));
}

/**
 * Gracefully normalizes optional v1.1+ `quota_snapshot.pools[].rate_estimate`.
 * Supports eq_full_*_usd only, model_multipliers only, or both.
 * Invalid or out-of-range fields are ignored silently so older or partial
 * collectors never fail ingest.
 */
function normalizeRateEstimate(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const eq5h = isValidCapacityUsd(raw.eq_full_5h_usd) ? raw.eq_full_5h_usd : null;
  const eqWeekly = isValidCapacityUsd(raw.eq_full_weekly_usd) ? raw.eq_full_weekly_usd : null;
  const rate5h =
    typeof raw.rate_5h_pct_per_usd === 'number' &&
    Number.isFinite(raw.rate_5h_pct_per_usd) &&
    raw.rate_5h_pct_per_usd > 0
      ? raw.rate_5h_pct_per_usd
      : null;
  const rateWeekly =
    typeof raw.rate_weekly_pct_per_usd === 'number' &&
    Number.isFinite(raw.rate_weekly_pct_per_usd) &&
    raw.rate_weekly_pct_per_usd > 0
      ? raw.rate_weekly_pct_per_usd
      : null;
  const samples5h = isNonNegInt(raw.samples_5h) ? raw.samples_5h : 0;
  const samplesWeekly = isNonNegInt(raw.samples_weekly) ? raw.samples_weekly : 0;
  const source5h =
    typeof raw.source_5h === 'string' && raw.source_5h.trim().length > 0
      ? raw.source_5h.trim().slice(0, 64)
      : null;
  const sourceWeekly =
    typeof raw.source_weekly === 'string' && raw.source_weekly.trim().length > 0
      ? raw.source_weekly.trim().slice(0, 64)
      : null;
  const modelMultipliers = normalizeModelMultipliers(raw.model_multipliers);

  if (eq5h === null && eqWeekly === null && modelMultipliers.length === 0) return null;
  return {
    eq_full_5h_usd: eq5h,
    eq_full_weekly_usd: eqWeekly,
    rate_5h_pct_per_usd: rate5h,
    rate_weekly_pct_per_usd: rateWeekly,
    samples_5h: samples5h,
    samples_weekly: samplesWeekly,
    source_5h: source5h,
    source_weekly: sourceWeekly,
    model_multipliers: modelMultipliers,
  };
}

/**
 * Persists per-device model multiplier observations (monotonic by observed_at_ms)
 * and recomputes the pool's cross-device mathematical median in model_quota_weights
 * without ever overwriting admin override_multiplier.
 */
async function upsertAndRecomputeModelWeights(
  db,
  { poolKey, memberId, deviceId, observedAtMs, nowMs, multipliers },
) {
  if (!Array.isArray(multipliers) || multipliers.length === 0) return;

  const futureSkewLimitMs = nowMs + MAX_CLOCK_SKEW_MS;
  const recentCutoffMs = nowMs - MODEL_MULTIPLIER_WINDOW_MS;

  try {
    const [allDeviceRowsRes, existingWeightsRes] = await Promise.all([
      db
        .prepare(
          `SELECT series_key, member_id, device_id, model_label, multiplier, samples, observed_at_ms
           FROM device_model_multipliers
           WHERE pool_key = ?`,
        )
        .bind(poolKey)
        .all(),
      db
        .prepare(
          `SELECT series_key, model_label, auto_multiplier, auto_samples,
                  auto_device_count, auto_observed_at_ms
           FROM model_quota_weights
           WHERE pool_key = ?`,
        )
        .bind(poolKey)
        .all(),
    ]);

    const existingDeviceRows = (allDeviceRowsRes?.results || []).map((r) => ({ ...r }));
    const deviceKey = (mId, dId, sk) => `${mId}\0${dId}\0${sk}`;
    const existingByDeviceKey = new Map();
    for (const row of existingDeviceRows) {
      if (!row?.series_key) continue;
      existingByDeviceKey.set(deviceKey(row.member_id, row.device_id, row.series_key), row);
    }

    const existingWeightBySeries = new Map();
    for (const row of existingWeightsRes?.results || []) {
      if (!row?.series_key) continue;
      existingWeightBySeries.set(row.series_key, row);
    }

    const deviceStmts = [];
    for (const item of multipliers) {
      const k = deviceKey(memberId, deviceId, item.series_key);
      const prev = existingByDeviceKey.get(k) || null;
      const prevObs = prev ? Number(prev.observed_at_ms) : -1;
      const prevFuture = prev && prevObs > futureSkewLimitMs;

      // Monotonic guard: skip strictly older observations unless existing row is future-skewed
      if (prev && !prevFuture && observedAtMs < prevObs) {
        continue;
      }

      const valuesSame =
        prev &&
        !prevFuture &&
        prev.model_label === item.model_label &&
        numbersEqual(prev.multiplier, item.multiplier) &&
        Number(prev.samples) === item.samples;

      // Skip redundant writes when multiplier & samples are unchanged and freshness was recently confirmed
      if (
        valuesSame &&
        prevObs >= recentCutoffMs &&
        observedAtMs - prevObs < MODEL_MULTIPLIER_HEARTBEAT_MS
      ) {
        continue;
      }

      deviceStmts.push(
        db
          .prepare(
            `INSERT INTO device_model_multipliers (
               pool_key, series_key, member_id, device_id, model_label,
               multiplier, samples, observed_at_ms, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(pool_key, series_key, member_id, device_id) DO UPDATE SET
               model_label = excluded.model_label,
               multiplier = excluded.multiplier,
               samples = excluded.samples,
               observed_at_ms = excluded.observed_at_ms,
               updated_at = excluded.updated_at
             WHERE excluded.observed_at_ms >= device_model_multipliers.observed_at_ms
                OR device_model_multipliers.observed_at_ms > ?`,
          )
          .bind(
            poolKey,
            item.series_key,
            memberId,
            deviceId,
            item.model_label,
            item.multiplier,
            item.samples,
            observedAtMs,
            nowMs,
            futureSkewLimitMs,
          ),
      );

      // Reflect the accepted upsert in the in-memory view so median recomputation needs no extra SELECT
      const updatedRow = {
        series_key: item.series_key,
        member_id: memberId,
        device_id: deviceId,
        model_label: item.model_label,
        multiplier: item.multiplier,
        samples: item.samples,
        observed_at_ms: observedAtMs,
      };
      if (prev) {
        Object.assign(prev, updatedRow);
      } else {
        existingDeviceRows.push(updatedRow);
        existingByDeviceKey.set(k, updatedRow);
      }
    }

    if (deviceStmts.length > 0) {
      await db.batch(deviceStmts);
    }

    const bySeries = new Map();
    for (const row of existingDeviceRows) {
      const sk = row.series_key;
      if (!sk) continue;
      if (!bySeries.has(sk)) bySeries.set(sk, []);
      bySeries.get(sk).push(row);
    }

    const weightStmts = [];

    for (const [seriesKey, rows] of bySeries.entries()) {
      const validRows = rows.filter((r) => isValidModelMultiplier(Number(r.multiplier)));
      if (validRows.length === 0) continue;

      const recentRows = validRows.filter(
        (r) => Number(r.observed_at_ms) >= recentCutoffMs && Number(r.observed_at_ms) <= futureSkewLimitMs,
      );
      const chosenRows = recentRows.length > 0 ? recentRows : validRows;

      const medianRaw = computeMedian(chosenRows.map((r) => Number(r.multiplier)));
      if (medianRaw === null) continue;

      const autoMultiplier = roundTo(medianRaw, 2);
      let autoSamples = 0;
      let autoObservedAtMs = 0;
      let bestLabelRow = chosenRows[0];

      for (const r of chosenRows) {
        const obs = Number(r.observed_at_ms) || 0;
        const smp = Number(r.samples) || 0;
        autoSamples += smp;
        if (obs > autoObservedAtMs) autoObservedAtMs = obs;
        const bestObs = Number(bestLabelRow.observed_at_ms) || 0;
        const bestSmp = Number(bestLabelRow.samples) || 0;
        if (obs > bestObs || (obs === bestObs && smp > bestSmp)) {
          bestLabelRow = r;
        }
      }

      const modelLabel =
        typeof bestLabelRow.model_label === 'string' && bestLabelRow.model_label.trim().length > 0
          ? bestLabelRow.model_label.trim().slice(0, 64)
          : seriesKey;

      const prevWeight = existingWeightBySeries.get(seriesKey);
      const weightUnchanged =
        prevWeight &&
        prevWeight.model_label === modelLabel &&
        numbersEqual(prevWeight.auto_multiplier, autoMultiplier) &&
        Number(prevWeight.auto_samples) === autoSamples &&
        Number(prevWeight.auto_device_count) === chosenRows.length &&
        Number(prevWeight.auto_observed_at_ms) === autoObservedAtMs;

      if (weightUnchanged) continue;

      weightStmts.push(
        db
          .prepare(
            `INSERT INTO model_quota_weights (
               pool_key, series_key, model_label,
               auto_multiplier, auto_samples, auto_device_count, auto_observed_at_ms,
               override_multiplier, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
             ON CONFLICT(pool_key, series_key) DO UPDATE SET
               model_label = excluded.model_label,
               auto_multiplier = excluded.auto_multiplier,
               auto_samples = excluded.auto_samples,
               auto_device_count = excluded.auto_device_count,
               auto_observed_at_ms = excluded.auto_observed_at_ms,
               updated_at = excluded.updated_at`,
          )
          .bind(
            poolKey,
            seriesKey,
            modelLabel,
            autoMultiplier,
            autoSamples,
            chosenRows.length,
            autoObservedAtMs,
            nowMs,
          ),
      );
    }

    if (weightStmts.length > 0) {
      await db.batch(weightStmts);
    }
  } catch (err) {
    // Gracefully skip if running against a pre-003 D1 schema prior to migration
    if (/no such table/i.test(String(err?.message || err))) return;
    throw err;
  }
}

export function validateIngestPayload(body, nowMs = Date.now()) {
  if (body.schema_version !== SCHEMA_VERSION) {
    return { ok: false, error: `schema_version must be ${SCHEMA_VERSION}` };
  }

  if (body.sent_at_ms !== undefined && !isNonNegInt(body.sent_at_ms)) {
    return { ok: false, error: 'sent_at_ms must be a non-negative integer' };
  }

  // Validate device
  const dev = body.device;
  if (!dev || typeof dev !== 'object' || Array.isArray(dev)) {
    return { ok: false, error: 'device object is required' };
  }
  if (typeof dev.device_id !== 'string' || !DEVICE_ID_RE.test(dev.device_id)) {
    return { ok: false, error: 'device.device_id must match ^[a-zA-Z0-9._-]{3,64}$' };
  }
  if (typeof dev.device_label !== 'string' || !dev.device_label.trim() || dev.device_label.length > 128) {
    return { ok: false, error: 'device.device_label must be a non-empty string (<= 128 chars)' };
  }
  if (typeof dev.os !== 'string' || !VALID_OS.has(dev.os)) {
    return { ok: false, error: "device.os must be one of 'win32', 'darwin', 'linux'" };
  }
  if (dev.is_ephemeral !== undefined && typeof dev.is_ephemeral !== 'boolean') {
    return { ok: false, error: 'device.is_ephemeral must be a boolean' };
  }
  const accountMode = dev.account_mode ?? 'verified_account';
  if (!VALID_ACCOUNT_MODES.has(accountMode)) {
    return {
      ok: false,
      error: "device.account_mode must be 'verified_account' or 'assumed_single_account'",
    };
  }
  if (
    typeof dev.collector_version !== 'string' ||
    !dev.collector_version.trim() ||
    dev.collector_version.length > 64
  ) {
    return { ok: false, error: 'device.collector_version must be a non-empty string (<= 64 chars)' };
  }
  if (
    dev.usage_monitor_version !== undefined &&
    dev.usage_monitor_version !== null &&
    (typeof dev.usage_monitor_version !== 'string' || dev.usage_monitor_version.length > 64)
  ) {
    return { ok: false, error: 'device.usage_monitor_version must be a string or null' };
  }
  const syncStatus = dev.sync_status ?? 'ok';
  if (!VALID_SYNC_STATUSES.has(syncStatus)) {
    return {
      ok: false,
      error: "device.sync_status must be one of 'ok', 'stale_quota', 'schema_warn', 'cli_fallback'",
    };
  }
  if (
    dev.sync_note !== undefined &&
    dev.sync_note !== null &&
    (typeof dev.sync_note !== 'string' || dev.sync_note.length > 500)
  ) {
    return { ok: false, error: 'device.sync_note must be a string (<= 500 chars) or null' };
  }

  const normalizedDevice = {
    device_id: dev.device_id,
    device_label: dev.device_label.trim(),
    os: dev.os,
    is_ephemeral: dev.is_ephemeral ? 1 : 0,
    account_mode: accountMode,
    collector_version: dev.collector_version.trim(),
    usage_monitor_version: dev.usage_monitor_version ?? null,
    sync_status: syncStatus,
    sync_note: dev.sync_note ?? null,
  };

  // Validate hourly[]
  const hourly = body.hourly ?? [];
  if (!Array.isArray(hourly)) {
    return { ok: false, error: 'hourly must be an array' };
  }
  if (hourly.length > MAX_HOURLY_ENTRIES) {
    return { ok: false, error: `hourly cannot exceed ${MAX_HOURLY_ENTRIES} entries per request` };
  }

  const seenHours = new Set();
  const normalizedHourly = [];

  const maxAllowedBucketStartMs = floorHourMs(nowMs + MAX_CLOCK_SKEW_MS);

  for (let i = 0; i < hourly.length; i += 1) {
    const h = hourly[i];
    if (!h || typeof h !== 'object' || Array.isArray(h)) {
      return { ok: false, error: `hourly[${i}] must be an object` };
    }
    if (!isNonNegInt(h.bucket_start_ms) || h.bucket_start_ms % HOUR_MS !== 0) {
      return {
        ok: false,
        error: `hourly[${i}].bucket_start_ms must be a non-negative integer divisible by ${HOUR_MS}`,
      };
    }
    if (h.bucket_start_ms > maxAllowedBucketStartMs) {
      return {
        ok: false,
        error: `hourly[${i}].bucket_start_ms (${h.bucket_start_ms}) is in the future; check device clock`,
      };
    }
    if (seenHours.has(h.bucket_start_ms)) {
      return {
        ok: false,
        error: `Duplicate bucket_start_ms (${h.bucket_start_ms}) in hourly[]`,
      };
    }
    seenHours.add(h.bucket_start_ms);

    if (typeof h.report_date !== 'string' || !REPORT_DATE_RE.test(h.report_date)) {
      return { ok: false, error: `hourly[${i}].report_date must match YYYY-MM-DD` };
    }
    if (typeof h.bucket_hour !== 'string' || !BUCKET_HOUR_RE.test(h.bucket_hour)) {
      return { ok: false, error: `hourly[${i}].bucket_hour must match YYYY-MM-DD HH:00` };
    }

    const t = h.totals;
    if (!t || typeof t !== 'object' || Array.isArray(t)) {
      return { ok: false, error: `hourly[${i}].totals object is required` };
    }
    const intTotalFields = [
      'calls',
      'sessions',
      'input_tokens',
      'cache_read_tokens',
      'output_tokens',
      'thinking_tokens',
      'total_tokens',
      'unpriced_calls',
    ];
    for (const f of intTotalFields) {
      if (!isNonNegInt(t[f])) {
        return { ok: false, error: `hourly[${i}].totals.${f} must be a non-negative integer` };
      }
    }
    if (!isNonNegFinite(t.cost_usd) || !isNonNegFinite(t.saved_cost_usd)) {
      return {
        ok: false,
        error: `hourly[${i}].totals.cost_usd and saved_cost_usd must be non-negative finite numbers`,
      };
    }

    const models = h.models ?? [];
    if (!Array.isArray(models)) {
      return { ok: false, error: `hourly[${i}].models must be an array` };
    }
    const seenModels = new Set();
    const normalizedModels = [];
    for (let j = 0; j < models.length; j += 1) {
      const m = models[j];
      if (!m || typeof m !== 'object' || Array.isArray(m)) {
        return { ok: false, error: `hourly[${i}].models[${j}] must be an object` };
      }
      if (typeof m.model_id !== 'string' || !m.model_id.trim() || m.model_id.length > 128) {
        return { ok: false, error: `hourly[${i}].models[${j}].model_id must be a non-empty string` };
      }
      const trimmedModelId = m.model_id.trim();
      if (seenModels.has(trimmedModelId)) {
        return {
          ok: false,
          error: `Duplicate model_id '${trimmedModelId}' in hourly[${i}].models`,
        };
      }
      seenModels.add(trimmedModelId);

      if (typeof m.model_short !== 'string' || !m.model_short.trim() || m.model_short.length > 128) {
        return { ok: false, error: `hourly[${i}].models[${j}].model_short must be a non-empty string` };
      }
      if (!MODEL_POOL_KEYS.includes(m.pool_key)) {
        return {
          ok: false,
          error: `hourly[${i}].models[${j}].pool_key must be one of ${MODEL_POOL_KEYS.join(', ')}`,
        };
      }
      const intModelFields = [
        'calls',
        'input_tokens',
        'cache_read_tokens',
        'output_tokens',
        'thinking_tokens',
        'total_tokens',
        'unpriced_calls',
      ];
      for (const f of intModelFields) {
        if (!isNonNegInt(m[f])) {
          return {
            ok: false,
            error: `hourly[${i}].models[${j}].${f} must be a non-negative integer`,
          };
        }
      }
      if (!isNonNegFinite(m.cost_usd) || !isNonNegFinite(m.saved_cost_usd)) {
        return {
          ok: false,
          error: `hourly[${i}].models[${j}].cost_usd and saved_cost_usd must be non-negative finite numbers`,
        };
      }

      normalizedModels.push({
        model_id: trimmedModelId,
        model_short: m.model_short.trim(),
        pool_key: m.pool_key,
        calls: m.calls,
        input_tokens: m.input_tokens,
        cache_read_tokens: m.cache_read_tokens,
        output_tokens: m.output_tokens,
        thinking_tokens: m.thinking_tokens,
        total_tokens: m.total_tokens,
        cost_usd: m.cost_usd,
        saved_cost_usd: m.saved_cost_usd,
        unpriced_calls: m.unpriced_calls,
      });
    }

    normalizedHourly.push({
      bucket_hour: h.bucket_hour,
      bucket_start_ms: h.bucket_start_ms,
      report_date: h.report_date,
      totals: {
        calls: t.calls,
        sessions: t.sessions,
        input_tokens: t.input_tokens,
        cache_read_tokens: t.cache_read_tokens,
        output_tokens: t.output_tokens,
        thinking_tokens: t.thinking_tokens,
        total_tokens: t.total_tokens,
        cost_usd: t.cost_usd,
        saved_cost_usd: t.saved_cost_usd,
        unpriced_calls: t.unpriced_calls,
      },
      models: normalizedModels,
    });
  }

  // Validate optional quota_snapshot
  let normalizedQuota = null;
  let quotaIgnoredReason = null;
  if (body.quota_snapshot !== undefined && body.quota_snapshot !== null) {
    const qs = body.quota_snapshot;
    if (typeof qs !== 'object' || Array.isArray(qs)) {
      return { ok: false, error: 'quota_snapshot must be an object or null' };
    }
    if (!isNonNegInt(qs.observed_at_ms)) {
      return { ok: false, error: 'quota_snapshot.observed_at_ms must be a non-negative integer' };
    }
    if (typeof qs.is_stale !== 'boolean') {
      return { ok: false, error: 'quota_snapshot.is_stale must be a boolean' };
    }
    if (!Array.isArray(qs.pools)) {
      return { ok: false, error: 'quota_snapshot.pools must be an array' };
    }

    if (qs.observed_at_ms > nowMs + MAX_CLOCK_SKEW_MS) {
      quotaIgnoredReason = 'future_observed_at';
    } else {
      const effectiveObservedAtMs = qs.observed_at_ms > nowMs ? nowMs : qs.observed_at_ms;
      const tier = qs.tier && typeof qs.tier === 'object' && !Array.isArray(qs.tier) ? qs.tier : {};
      const tierMultiplier =
        tier.tier_multiplier === null || tier.tier_multiplier === undefined
          ? null
          : typeof tier.tier_multiplier === 'number' && Number.isFinite(tier.tier_multiplier)
            ? tier.tier_multiplier
            : null;

      const seenPools = new Set();
      const normalizedPools = [];
      for (let i = 0; i < qs.pools.length; i += 1) {
        const p = qs.pools[i];
        if (!p || typeof p !== 'object' || Array.isArray(p)) {
          return { ok: false, error: `quota_snapshot.pools[${i}] must be an object` };
        }
        if (!QUOTA_POOL_KEYS.includes(p.pool_key)) {
          return {
            ok: false,
            error: `quota_snapshot.pools[${i}].pool_key must be 'gemini' or 'claude_gpt'`,
          };
        }
        if (seenPools.has(p.pool_key)) {
          return { ok: false, error: `Duplicate pool_key '${p.pool_key}' in quota_snapshot.pools` };
        }
        seenPools.add(p.pool_key);

        const rem5h = validatePct(p.remaining_5h_pct, `quota_snapshot.pools[${i}].remaining_5h_pct`);
        if (!rem5h.ok) return rem5h;
        const remWeekly = validatePct(
          p.remaining_weekly_pct,
          `quota_snapshot.pools[${i}].remaining_weekly_pct`,
        );
        if (!remWeekly.ok) return remWeekly;
        const reset5h = validateNullableEpochMs(
          p.reset_5h_ms,
          `quota_snapshot.pools[${i}].reset_5h_ms`,
        );
        if (!reset5h.ok) return reset5h;
        const resetWeekly = validateNullableEpochMs(
          p.reset_weekly_ms,
          `quota_snapshot.pools[${i}].reset_weekly_ms`,
        );
        if (!resetWeekly.ok) return resetWeekly;

        let recentPoints = [];
        if (p.recent_points !== undefined && p.recent_points !== null) {
          if (!Array.isArray(p.recent_points) || p.recent_points.length > MAX_RECENT_POINTS) {
            return {
              ok: false,
              error: `quota_snapshot.pools[${i}].recent_points must be an array (<= ${MAX_RECENT_POINTS} items)`,
            };
          }
          for (let k = 0; k < p.recent_points.length; k += 1) {
            const pt = p.recent_points[k];
            if (!Array.isArray(pt) || pt.length < 3 || !isNonNegInt(pt[0])) {
              return {
                ok: false,
                error: `quota_snapshot.pools[${i}].recent_points[${k}] must be [tsMs, rem5hPct, remWeeklyPct]`,
              };
            }
            const p5 = validatePct(pt[1], `recent_points[${k}][1]`);
            if (!p5.ok) return p5;
            const pw = validatePct(pt[2], `recent_points[${k}][2]`);
            if (!pw.ok) return pw;
            recentPoints.push([pt[0], p5.value, pw.value]);
          }
        }

        normalizedPools.push({
          pool_key: p.pool_key,
          pool_family: POOL_FAMILY_MAP[p.pool_key],
          remaining_5h_pct: rem5h.value,
          reset_5h_ms: reset5h.value,
          remaining_weekly_pct: remWeekly.value,
          reset_weekly_ms: resetWeekly.value,
          recent_points: recentPoints,
          rate_estimate: normalizeRateEstimate(p.rate_estimate),
        });
      }

      normalizedQuota = {
        observed_at_ms: effectiveObservedAtMs,
        is_stale:
          qs.is_stale || effectiveObservedAtMs <= 0 || nowMs - effectiveObservedAtMs > QUOTA_STALE_MS,
        tier: {
          tier_id: typeof tier.tier_id === 'string' ? tier.tier_id.slice(0, 64) : null,
          tier_name: typeof tier.tier_name === 'string' ? tier.tier_name.slice(0, 64) : null,
          tier_multiplier: tierMultiplier,
          plan_name: typeof tier.plan_name === 'string' ? tier.plan_name.slice(0, 64) : null,
        },
        pools: normalizedPools,
      };
    }
  }

  return {
    ok: true,
    payload: {
      device: normalizedDevice,
      hourly: normalizedHourly,
      quota_snapshot: normalizedQuota,
      quota_ignored_reason: quotaIgnoredReason,
    },
  };
}

/**
 * POST /api/v1/ingest (Auth: Member Bearer Token)
 */
export async function handleIngest(request, env, ctx = null, nowMs = Date.now()) {
  const auth = await authenticateMember(request, env);
  if (!auth.ok) return auth.response;

  const parsed = await readJsonBody(request, 8 * 1024 * 1024);
  if (!parsed.ok) return parsed.response;

  const validated = validateIngestPayload(parsed.data, nowMs);
  if (!validated.ok) {
    return errorResponse(400, 'INVALID_PAYLOAD', validated.error);
  }

  const {
    device,
    hourly,
    quota_snapshot: quotaSnapshot,
    quota_ignored_reason: quotaIgnoredReason,
  } = validated.payload;
  const memberId = auth.member.member_id;
  const deviceId = device.device_id;

  // 1. Atomic device heartbeat + non-destructive hourly & per-model upserts
  // Chunk only on whole-hour boundaries when a huge backfill exceeds batch size limits.
  const deviceUpsertStmt = env.DB.prepare(
    `INSERT INTO devices (
       member_id, device_id, device_label, os, is_ephemeral,
       account_mode, collector_version, usage_monitor_version,
       last_seen_at, last_sync_status, last_sync_note
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(member_id, device_id) DO UPDATE SET
       device_label = excluded.device_label,
       os = excluded.os,
       is_ephemeral = excluded.is_ephemeral,
       account_mode = excluded.account_mode,
       collector_version = excluded.collector_version,
       usage_monitor_version = excluded.usage_monitor_version,
       last_seen_at = excluded.last_seen_at,
       last_sync_status = excluded.last_sync_status,
       last_sync_note = excluded.last_sync_note`,
  ).bind(
    memberId,
    deviceId,
    device.device_label,
    device.os,
    device.is_ephemeral,
    device.account_mode,
    device.collector_version,
    device.usage_monitor_version,
    nowMs,
    device.sync_status,
    device.sync_note,
  );

  // Prefetch existing hourly + model rows in the incoming bucket range so unchanged
  // historical hours skip all D1 writes (conserving the 100k/day D1 rows_written budget).
  const existingUsageByBucket = new Map();
  const existingModelsByBucket = new Map();
  if (hourly.length > 0) {
    let minBucketMs = hourly[0].bucket_start_ms;
    let maxBucketMs = hourly[0].bucket_start_ms;
    for (let i = 1; i < hourly.length; i += 1) {
      const b = hourly[i].bucket_start_ms;
      if (b < minBucketMs) minBucketMs = b;
      if (b > maxBucketMs) maxBucketMs = b;
    }

    const [existingUsageRes, existingModelsRes] = await Promise.all([
      env.DB.prepare(
        `SELECT bucket_hour, bucket_start_ms, report_date,
                calls, sessions, input_tokens, cache_read_tokens,
                output_tokens, thinking_tokens, total_tokens,
                cost_usd, saved_cost_usd, unpriced_calls
         FROM device_hourly_usage
         WHERE member_id = ? AND device_id = ?
           AND bucket_start_ms >= ? AND bucket_start_ms <= ?`,
      )
        .bind(memberId, deviceId, minBucketMs, maxBucketMs)
        .all(),
      env.DB.prepare(
        `SELECT bucket_hour, bucket_start_ms, report_date, model_id,
                model_short, pool_key, calls, input_tokens,
                cache_read_tokens, output_tokens, thinking_tokens,
                total_tokens, cost_usd, saved_cost_usd, unpriced_calls
         FROM device_hourly_models
         WHERE member_id = ? AND device_id = ?
           AND bucket_start_ms >= ? AND bucket_start_ms <= ?`,
      )
        .bind(memberId, deviceId, minBucketMs, maxBucketMs)
        .all(),
    ]);

    for (const row of existingUsageRes?.results || []) {
      existingUsageByBucket.set(Number(row.bucket_start_ms), row);
    }
    for (const row of existingModelsRes?.results || []) {
      const b = Number(row.bucket_start_ms);
      let mMap = existingModelsByBucket.get(b);
      if (!mMap) {
        mMap = new Map();
        existingModelsByBucket.set(b, mMap);
      }
      mMap.set(row.model_id, row);
    }
  }

  let currentBatch = [deviceUpsertStmt];
  let hoursUpserted = 0;
  let modelsUpserted = 0;

  for (const h of hourly) {
    const hourStmts = [];
    const existingUsage = existingUsageByBucket.get(h.bucket_start_ms) || null;
    const existingModelsMap = existingModelsByBucket.get(h.bucket_start_ms) || null;
    let hourMutated = false;

    if (!hourlyUsageUnchanged(existingUsage, h)) {
      hourMutated = true;
      const usageIndexColsUnchanged =
        existingUsage &&
        existingUsage.bucket_hour === h.bucket_hour &&
        existingUsage.report_date === h.report_date;
      // Omitting indexed columns (report_date) from DO UPDATE avoids rewriting
      // idx_hourly_usage_date_member on in-place counter updates (1 row_written vs 2).
      const usageSql = usageIndexColsUnchanged
        ? `INSERT INTO device_hourly_usage (
             bucket_hour, bucket_start_ms, report_date, member_id, device_id,
             calls, sessions, input_tokens, cache_read_tokens, output_tokens,
             thinking_tokens, total_tokens, cost_usd, saved_cost_usd,
             unpriced_calls, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(bucket_start_ms, member_id, device_id) DO UPDATE SET
             calls = excluded.calls,
             sessions = excluded.sessions,
             input_tokens = excluded.input_tokens,
             cache_read_tokens = excluded.cache_read_tokens,
             output_tokens = excluded.output_tokens,
             thinking_tokens = excluded.thinking_tokens,
             total_tokens = excluded.total_tokens,
             cost_usd = excluded.cost_usd,
             saved_cost_usd = excluded.saved_cost_usd,
             unpriced_calls = excluded.unpriced_calls,
             updated_at = excluded.updated_at`
        : `INSERT INTO device_hourly_usage (
             bucket_hour, bucket_start_ms, report_date, member_id, device_id,
             calls, sessions, input_tokens, cache_read_tokens, output_tokens,
             thinking_tokens, total_tokens, cost_usd, saved_cost_usd,
             unpriced_calls, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(bucket_start_ms, member_id, device_id) DO UPDATE SET
             bucket_hour = excluded.bucket_hour,
             report_date = excluded.report_date,
             calls = excluded.calls,
             sessions = excluded.sessions,
             input_tokens = excluded.input_tokens,
             cache_read_tokens = excluded.cache_read_tokens,
             output_tokens = excluded.output_tokens,
             thinking_tokens = excluded.thinking_tokens,
             total_tokens = excluded.total_tokens,
             cost_usd = excluded.cost_usd,
             saved_cost_usd = excluded.saved_cost_usd,
             unpriced_calls = excluded.unpriced_calls,
             updated_at = excluded.updated_at`;

      hourStmts.push(
        env.DB.prepare(usageSql).bind(
          h.bucket_hour,
          h.bucket_start_ms,
          h.report_date,
          memberId,
          deviceId,
          h.totals.calls,
          h.totals.sessions,
          h.totals.input_tokens,
          h.totals.cache_read_tokens,
          h.totals.output_tokens,
          h.totals.thinking_tokens,
          h.totals.total_tokens,
          h.totals.cost_usd,
          h.totals.saved_cost_usd,
          h.totals.unpriced_calls,
          nowMs,
        ),
      );
    }

    // Surgical diff for device_hourly_models: delete only removed model_ids,
    // and upsert only new/changed model rows (skipping unchanged rows completely).
    if (existingModelsMap && existingModelsMap.size > 0) {
      const incomingModelIds = new Set(h.models.map((m) => m.model_id));
      for (const existingModelId of existingModelsMap.keys()) {
        if (!incomingModelIds.has(existingModelId)) {
          hourMutated = true;
          hourStmts.push(
            env.DB.prepare(
              `DELETE FROM device_hourly_models
               WHERE bucket_start_ms = ? AND member_id = ? AND device_id = ? AND model_id = ?`,
            ).bind(h.bucket_start_ms, memberId, deviceId, existingModelId),
          );
        }
      }
    }

    for (const m of h.models) {
      const existingModel = existingModelsMap ? existingModelsMap.get(m.model_id) || null : null;
      if (hourlyModelUnchanged(existingModel, h.bucket_hour, h.report_date, m)) {
        continue;
      }

      modelsUpserted += 1;
      hourMutated = true;

      const modelIndexColsUnchanged =
        existingModel &&
        existingModel.bucket_hour === h.bucket_hour &&
        existingModel.report_date === h.report_date &&
        existingModel.pool_key === m.pool_key;

      // Omitting indexed columns (report_date, pool_key) from DO UPDATE avoids
      // rewriting secondary indexes on in-place counter updates (1 row_written vs 5).
      const modelSql = modelIndexColsUnchanged
        ? `INSERT INTO device_hourly_models (
             bucket_hour, bucket_start_ms, report_date, member_id, device_id,
             model_id, model_short, pool_key, calls, input_tokens,
             cache_read_tokens, output_tokens, thinking_tokens, total_tokens,
             cost_usd, saved_cost_usd, unpriced_calls, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(bucket_start_ms, member_id, device_id, model_id) DO UPDATE SET
             model_short = excluded.model_short,
             calls = excluded.calls,
             input_tokens = excluded.input_tokens,
             cache_read_tokens = excluded.cache_read_tokens,
             output_tokens = excluded.output_tokens,
             thinking_tokens = excluded.thinking_tokens,
             total_tokens = excluded.total_tokens,
             cost_usd = excluded.cost_usd,
             saved_cost_usd = excluded.saved_cost_usd,
             unpriced_calls = excluded.unpriced_calls,
             updated_at = excluded.updated_at`
        : `INSERT INTO device_hourly_models (
             bucket_hour, bucket_start_ms, report_date, member_id, device_id,
             model_id, model_short, pool_key, calls, input_tokens,
             cache_read_tokens, output_tokens, thinking_tokens, total_tokens,
             cost_usd, saved_cost_usd, unpriced_calls, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(bucket_start_ms, member_id, device_id, model_id) DO UPDATE SET
             bucket_hour = excluded.bucket_hour,
             report_date = excluded.report_date,
             model_short = excluded.model_short,
             pool_key = excluded.pool_key,
             calls = excluded.calls,
             input_tokens = excluded.input_tokens,
             cache_read_tokens = excluded.cache_read_tokens,
             output_tokens = excluded.output_tokens,
             thinking_tokens = excluded.thinking_tokens,
             total_tokens = excluded.total_tokens,
             cost_usd = excluded.cost_usd,
             saved_cost_usd = excluded.saved_cost_usd,
             unpriced_calls = excluded.unpriced_calls,
             updated_at = excluded.updated_at`;

      hourStmts.push(
        env.DB.prepare(modelSql).bind(
          h.bucket_hour,
          h.bucket_start_ms,
          h.report_date,
          memberId,
          deviceId,
          m.model_id,
          m.model_short,
          m.pool_key,
          m.calls,
          m.input_tokens,
          m.cache_read_tokens,
          m.output_tokens,
          m.thinking_tokens,
          m.total_tokens,
          m.cost_usd,
          m.saved_cost_usd,
          m.unpriced_calls,
          nowMs,
        ),
      );
    }

    if (hourMutated) {
      hoursUpserted += 1;
    }

    if (hourStmts.length === 0) continue;

    if (currentBatch.length > 0 && currentBatch.length + hourStmts.length > BATCH_STMT_CHUNK_LIMIT) {
      await env.DB.batch(currentBatch);
      currentBatch = [];
    }
    currentBatch.push(...hourStmts);
  }

  if (currentBatch.length > 0) {
    await env.DB.batch(currentBatch);
  }

  // 2. Monotonic quota snapshot updates + automatic cycle reset detection
  const poolsUpdated = [];
  const cyclesOpened = [];

  if (quotaSnapshot && quotaSnapshot.pools.length > 0) {
    const settings = await loadAppSettings(env);
    const incomingStaleInt = quotaSnapshot.is_stale ? 1 : 0;

    for (const pool of quotaSnapshot.pools) {
      const [existingMember, existingShared, existingCapacity] = await Promise.all([
        env.DB.prepare(
          `SELECT * FROM member_quota_snapshots WHERE member_id = ? AND pool_key = ?`,
        )
          .bind(memberId, pool.pool_key)
          .first(),
        env.DB.prepare(`SELECT * FROM shared_quota_state WHERE pool_key = ?`)
          .bind(pool.pool_key)
          .first(),
        !quotaSnapshot.is_stale && pool.rate_estimate
          ? env.DB.prepare(`SELECT * FROM pool_capacity_state WHERE pool_key = ?`)
              .bind(pool.pool_key)
              .first()
          : Promise.resolve(null),
      ]);

      const existingMemberFuture =
        existingMember && Number(existingMember.observed_at_ms) > nowMs + MAX_CLOCK_SKEW_MS;
      const existingMemberStale = existingMember
        ? Boolean(existingMember.is_stale) || existingMemberFuture
        : false;
      const shouldUpdateMember =
        !existingMember ||
        (!quotaSnapshot.is_stale && existingMemberStale) ||
        (quotaSnapshot.is_stale === existingMemberStale &&
          quotaSnapshot.observed_at_ms >= Number(existingMember.observed_at_ms));

      const existingSharedFuture =
        existingShared && Number(existingShared.observed_at_ms) > nowMs + MAX_CLOCK_SKEW_MS;
      const existingSharedStale = existingShared
        ? Boolean(existingShared.is_stale) || existingSharedFuture
        : false;
      const shouldUpdateShared =
        !existingShared ||
        (!quotaSnapshot.is_stale && existingSharedStale) ||
        (quotaSnapshot.is_stale === existingSharedStale &&
          quotaSnapshot.observed_at_ms >= Number(existingShared.observed_at_ms));

      const quotaStmts = [];
      const incomingMemberQuota = {
        pool_family: pool.pool_family,
        remaining_5h_pct: pool.remaining_5h_pct,
        reset_5h_ms: pool.reset_5h_ms,
        remaining_weekly_pct: pool.remaining_weekly_pct,
        reset_weekly_ms: pool.reset_weekly_ms,
        tier_id: quotaSnapshot.tier.tier_id,
        tier_name: quotaSnapshot.tier.tier_name,
        tier_multiplier: quotaSnapshot.tier.tier_multiplier,
        plan_name: quotaSnapshot.tier.plan_name,
        is_stale: incomingStaleInt,
        observed_at_ms: quotaSnapshot.observed_at_ms,
        reported_by_device: deviceId,
        reported_by_member: memberId,
      };
      const memberQuotaChanged =
        shouldUpdateMember && !quotaSnapshotRowUnchanged(existingMember, incomingMemberQuota);
      const sharedQuotaChanged =
        shouldUpdateShared &&
        !quotaSnapshotRowUnchanged(existingShared, incomingMemberQuota, { includeMember: true });

      if (memberQuotaChanged) {
        quotaStmts.push(
          env.DB.prepare(
            `INSERT INTO member_quota_snapshots (
               member_id, pool_key, pool_family, remaining_5h_pct, reset_5h_ms,
               remaining_weekly_pct, reset_weekly_ms, tier_id, tier_name,
               tier_multiplier, plan_name, is_stale, observed_at_ms,
               reported_by_device, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(member_id, pool_key) DO UPDATE SET
               pool_family = excluded.pool_family,
               remaining_5h_pct = excluded.remaining_5h_pct,
               reset_5h_ms = excluded.reset_5h_ms,
               remaining_weekly_pct = excluded.remaining_weekly_pct,
               reset_weekly_ms = excluded.reset_weekly_ms,
               tier_id = excluded.tier_id,
               tier_name = excluded.tier_name,
               tier_multiplier = excluded.tier_multiplier,
               plan_name = excluded.plan_name,
               is_stale = excluded.is_stale,
               observed_at_ms = excluded.observed_at_ms,
               reported_by_device = excluded.reported_by_device,
               updated_at = excluded.updated_at`,
          ).bind(
            memberId,
            pool.pool_key,
            pool.pool_family,
            pool.remaining_5h_pct,
            pool.reset_5h_ms,
            pool.remaining_weekly_pct,
            pool.reset_weekly_ms,
            quotaSnapshot.tier.tier_id,
            quotaSnapshot.tier.tier_name,
            quotaSnapshot.tier.tier_multiplier,
            quotaSnapshot.tier.plan_name,
            incomingStaleInt,
            quotaSnapshot.observed_at_ms,
            deviceId,
            nowMs,
          ),
        );
      }

      if (sharedQuotaChanged) {
        quotaStmts.push(
          env.DB.prepare(
            `INSERT INTO shared_quota_state (
               pool_key, pool_family, remaining_5h_pct, reset_5h_ms,
               remaining_weekly_pct, reset_weekly_ms, tier_id, tier_name,
               tier_multiplier, plan_name, is_stale, observed_at_ms,
               reported_by_member, reported_by_device, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(pool_key) DO UPDATE SET
               pool_family = excluded.pool_family,
               remaining_5h_pct = excluded.remaining_5h_pct,
               reset_5h_ms = excluded.reset_5h_ms,
               remaining_weekly_pct = excluded.remaining_weekly_pct,
               reset_weekly_ms = excluded.reset_weekly_ms,
               tier_id = excluded.tier_id,
               tier_name = excluded.tier_name,
               tier_multiplier = excluded.tier_multiplier,
               plan_name = excluded.plan_name,
               is_stale = excluded.is_stale,
               observed_at_ms = excluded.observed_at_ms,
               reported_by_member = excluded.reported_by_member,
               reported_by_device = excluded.reported_by_device,
               updated_at = excluded.updated_at`,
          ).bind(
            pool.pool_key,
            pool.pool_family,
            pool.remaining_5h_pct,
            pool.reset_5h_ms,
            pool.remaining_weekly_pct,
            pool.reset_weekly_ms,
            quotaSnapshot.tier.tier_id,
            quotaSnapshot.tier.tier_name,
            quotaSnapshot.tier.tier_multiplier,
            quotaSnapshot.tier.plan_name,
            incomingStaleInt,
            quotaSnapshot.observed_at_ms,
            memberId,
            deviceId,
            nowMs,
          ),
        );
      }

      // Auto-calibrate pool capacity from fresh collector rate_estimate (monotonic by observed_at_ms)
      if (!quotaSnapshot.is_stale && pool.rate_estimate) {
        const re = pool.rate_estimate;
        const invertedWeekly =
          re.eq_full_5h_usd != null &&
          re.eq_full_weekly_usd != null &&
          re.eq_full_weekly_usd < re.eq_full_5h_usd;
        const canUpdate5h =
          re.eq_full_5h_usd != null && (re.source_5h === 'calibrated' || re.samples_5h >= 5);
        const canUpdateWeekly =
          re.eq_full_weekly_usd != null &&
          (re.source_weekly === 'calibrated' || re.samples_weekly >= 5);
        const prevAutoObserved = Number(existingCapacity?.auto_observed_at_ms || 0);
        const prevAutoFuture = prevAutoObserved > nowMs + MAX_CLOCK_SKEW_MS;

        if (
          !invertedWeekly &&
          (canUpdate5h || canUpdateWeekly) &&
          (prevAutoFuture || quotaSnapshot.observed_at_ms >= prevAutoObserved)
        ) {
          const baseCap = prevAutoFuture ? null : existingCapacity;
          const defaults = DEFAULT_POOL_CAPACITIES[pool.pool_key];
          const nextAuto5h = canUpdate5h
            ? re.eq_full_5h_usd
            : (baseCap?.auto_eq_full_5h_usd ?? null);
          const nextAutoWeekly = canUpdateWeekly
            ? re.eq_full_weekly_usd
            : (baseCap?.auto_eq_full_weekly_usd ?? null);
          const mergedInvertedWeekly =
            nextAuto5h != null && nextAutoWeekly != null && nextAutoWeekly < nextAuto5h;

          if (!mergedInvertedWeekly) {
            const nextSource5h = canUpdate5h
              ? re.source_5h || 'calibrated'
              : (baseCap?.auto_source_5h ?? null);
            const nextSourceWeekly = canUpdateWeekly
              ? re.source_weekly || 'calibrated'
              : (baseCap?.auto_source_weekly ?? null);
            const nextSamples5h = canUpdate5h
              ? re.samples_5h
              : Number(baseCap?.auto_samples_5h || 0);
            const nextSamplesWeekly = canUpdateWeekly
              ? re.samples_weekly
              : Number(baseCap?.auto_samples_weekly || 0);

            const capUnchanged =
              baseCap &&
              numbersEqual(baseCap.auto_eq_full_5h_usd, nextAuto5h) &&
              numbersEqual(baseCap.auto_eq_full_weekly_usd, nextAutoWeekly) &&
              nullableValuesEqual(baseCap.auto_source_5h, nextSource5h) &&
              nullableValuesEqual(baseCap.auto_source_weekly, nextSourceWeekly) &&
              Number(baseCap.auto_samples_5h || 0) === nextSamples5h &&
              Number(baseCap.auto_samples_weekly || 0) === nextSamplesWeekly &&
              Number(baseCap.auto_observed_at_ms || 0) === quotaSnapshot.observed_at_ms &&
              nullableValuesEqual(baseCap.auto_reported_by, memberId);

            if (!capUnchanged) {
              quotaStmts.push(
                env.DB.prepare(
                  `INSERT INTO pool_capacity_state (
                     pool_key, default_eq_full_5h_usd, default_eq_full_weekly_usd,
                     auto_eq_full_5h_usd, auto_eq_full_weekly_usd,
                     auto_source_5h, auto_source_weekly,
                     auto_samples_5h, auto_samples_weekly,
                     auto_observed_at_ms, auto_reported_by, updated_at
                   ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(pool_key) DO UPDATE SET
                     auto_eq_full_5h_usd = excluded.auto_eq_full_5h_usd,
                     auto_eq_full_weekly_usd = excluded.auto_eq_full_weekly_usd,
                     auto_source_5h = excluded.auto_source_5h,
                     auto_source_weekly = excluded.auto_source_weekly,
                     auto_samples_5h = excluded.auto_samples_5h,
                     auto_samples_weekly = excluded.auto_samples_weekly,
                     auto_observed_at_ms = excluded.auto_observed_at_ms,
                     auto_reported_by = excluded.auto_reported_by,
                     updated_at = excluded.updated_at`,
                ).bind(
                  pool.pool_key,
                  defaults.eq_full_5h_usd,
                  defaults.eq_full_weekly_usd,
                  nextAuto5h,
                  nextAutoWeekly,
                  nextSource5h,
                  nextSourceWeekly,
                  nextSamples5h,
                  nextSamplesWeekly,
                  quotaSnapshot.observed_at_ms,
                  memberId,
                  nowMs,
                ),
              );
            }
          }
        }
      }

      if (quotaStmts.length > 0) {
        await env.DB.batch(quotaStmts);
      }
      if (memberQuotaChanged || sharedQuotaChanged) {
        poolsUpdated.push(pool.pool_key);
      }

      // Persist per-device model multipliers and recompute cross-device median weights
      if (
        !quotaSnapshot.is_stale &&
        pool.rate_estimate &&
        pool.rate_estimate.model_multipliers.length > 0
      ) {
        await upsertAndRecomputeModelWeights(env.DB, {
          poolKey: pool.pool_key,
          memberId,
          deviceId,
          observedAtMs: quotaSnapshot.observed_at_ms,
          nowMs,
          multipliers: pool.rate_estimate.model_multipliers,
        });
      }

      const incomingCycleObj = {
        observed_at_ms: quotaSnapshot.observed_at_ms,
        is_stale: quotaSnapshot.is_stale,
        remaining_weekly_pct: pool.remaining_weekly_pct,
        reset_weekly_ms: pool.reset_weekly_ms,
        recent_points: pool.recent_points,
      };

      // Always evaluate shared group-level weekly cycle
      if (shouldUpdateShared) {
        const sharedOpened = await evaluateAutoCycleTransition(env.DB, {
          scopeType: 'shared',
          memberId: '__shared__',
          poolKey: pool.pool_key,
          prev: existingSharedFuture ? null : existingShared,
          incoming: incomingCycleObj,
          triggeredByMember: memberId,
          trackingStartMs: settings.tracking_start_ms,
          nowMs,
        });
        if (sharedOpened) {
          cyclesOpened.push({
            cycle_id: sharedOpened.cycle_id,
            pool_key: sharedOpened.pool_key,
            open_reason: sharedOpened.open_reason,
            cycle_start_ms: sharedOpened.cycle_start_ms,
          });
        }
      }

      // Also evaluate per-member weekly cycle when group pool_mode is 'per_member'
      if (settings.pool_mode === 'per_member' && shouldUpdateMember) {
        const memberOpened = await evaluateAutoCycleTransition(env.DB, {
          scopeType: 'member',
          memberId,
          poolKey: pool.pool_key,
          prev: existingMemberFuture ? null : existingMember,
          incoming: incomingCycleObj,
          triggeredByMember: memberId,
          trackingStartMs: settings.tracking_start_ms,
          nowMs,
        });
        if (memberOpened) {
          cyclesOpened.push({
            cycle_id: memberOpened.cycle_id,
            pool_key: memberOpened.pool_key,
            open_reason: memberOpened.open_reason,
            cycle_start_ms: memberOpened.cycle_start_ms,
          });
        }
      }
    }
  }

  // 3. v2 alert extension point (no-op stub in v1)
  await afterIngestHook(env, ctx, {
    memberId,
    deviceId,
    hoursUpserted,
    modelsUpserted,
    quotaSnapshot,
    cyclesOpened,
    serverTimeMs: nowMs,
  });

  const responseBody = {
    ok: true,
    member_id: memberId,
    device_id: deviceId,
    hours_upserted: hoursUpserted,
    models_upserted: modelsUpserted,
    pools_updated: poolsUpdated,
    cycles_opened: cyclesOpened,
    server_time_ms: nowMs,
  };
  if (quotaIgnoredReason) {
    responseBody.quota_ignored_reason = quotaIgnoredReason;
  }
  return jsonResponse(responseBody);
}
