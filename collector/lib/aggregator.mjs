import {
  DEFAULT_TIMEZONE,
  DEFAULT_TRACKING_START_MS,
  SCHEMA_VERSION,
  UTC8_OFFSET_MS,
} from './config.mjs';
import { priceStep } from './pricing.mjs';

export const HOUR_MS = 3600000;
export const DAY_MS = 86400000;
export const MAX_HOURLY_PER_REQUEST = 744;

const EMAIL_PATTERN = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;
const LOCAL_PATH_PATTERN =
  /(?:^|[\s"'=(\[,:{<;`|/])(?:[a-z]:[\\/]|\\\\[^\\\s]+\\|file:\/\/|\/(?:users|home|root|volumes|var\/folders|content\/drive|mnt|gdrive)\/|~\/)/i;
const FORBIDDEN_KEYS = new Set([
  'email',
  'emails',
  'accountname',
  'account_name',
  'allowedaccounts',
  'allowed_accounts',
  'cascade_id',
  'cascadeid',
  'prompt',
  'prompts',
  'response',
  'workspace',
  'workspace_path',
  'cwd',
  'filepath',
  'file_path',
  'hostname',
  'username',
  'cache_write_tokens',
  'cachewritetokens',
]);

function clampNonNegSafeEpoch(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(n));
}

function round6(value) {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 1e6) / 1e6;
}

export function startOfUtc8DayMs(tMs) {
  const shifted = tMs + UTC8_OFFSET_MS;
  const dayStartShifted = Math.floor(shifted / DAY_MS) * DAY_MS;
  return dayStartShifted - UTC8_OFFSET_MS;
}

export function toUtc8Bucket(tMs) {
  const bucketStartMs = Math.floor(tMs / HOUR_MS) * HOUR_MS;
  const d = new Date(bucketStartMs + UTC8_OFFSET_MS);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const reportDate = `${yyyy}-${mm}-${dd}`;
  const bucketHour = `${reportDate} ${hh}:00`;
  return {
    bucket_start_ms: bucketStartMs,
    report_date: reportDate,
    bucket_hour: bucketHour,
  };
}

export function resolveSyncWindow({
  nowMs = Date.now(),
  trackingStartMs = DEFAULT_TRACKING_START_MS,
  syncDays = 7,
  backfill = null,
  sinceMs = null,
  lastSuccessAtMs = null,
} = {}) {
  const safeTrackingStart = Math.max(0, Math.floor(Number(trackingStartMs) || 0));
  const todayStartMs = startOfUtc8DayMs(nowMs);
  let scanAll = false;
  let requestedFromMs;

  if (sinceMs !== null && sinceMs !== undefined && Number.isFinite(sinceMs)) {
    requestedFromMs = Math.floor(sinceMs);
    scanAll = true;
  } else if (backfill === 'all') {
    requestedFromMs = safeTrackingStart;
    scanAll = true;
  } else if (typeof backfill === 'number' && Number.isFinite(backfill) && backfill > 0) {
    requestedFromMs = todayStartMs - Math.floor(backfill) * DAY_MS;
    scanAll = backfill > 30;
  } else {
    let windowDays = Math.max(1, Math.floor(Number(syncDays) || 7));
    // Auto-expand up to 30 days if lastSuccessAtMs is older than 5 days (protocol-v1.md §2.5)
    if (
      lastSuccessAtMs !== null &&
      lastSuccessAtMs !== undefined &&
      Number.isFinite(lastSuccessAtMs) &&
      lastSuccessAtMs > 0
    ) {
      const gapMs = nowMs - lastSuccessAtMs;
      if (gapMs > 5 * DAY_MS) {
        const daysSinceLastSync = Math.ceil(gapMs / DAY_MS);
        windowDays = Math.max(windowDays, Math.min(daysSinceLastSync + 2, 30));
      }
    }
    // "last 7 days + today"
    requestedFromMs = todayStartMs - windowDays * DAY_MS;
  }

  const effectiveMinMs = Math.max(requestedFromMs, safeTrackingStart);
  const fromBucketMs = Math.floor(effectiveMinMs / HOUR_MS) * HOUR_MS;
  const toBucketMs = Math.floor(nowMs / HOUR_MS) * HOUR_MS;

  return {
    timezone: DEFAULT_TIMEZONE,
    effectiveMinMs,
    from_bucket_ms: fromBucketMs,
    to_bucket_ms: Math.max(fromBucketMs, toBucketMs),
    scanAll,
  };
}

export function aggregateStepsToHourly(steps, catalog, { effectiveMinMs = 0, maxMs = Infinity } = {}) {
  const hourMap = new Map();

  for (const step of steps || []) {
    if (!step || !Number.isFinite(step.billingMs)) continue;
    if (step.billingMs < effectiveMinMs || step.billingMs > maxMs) continue;

    const bucket = toUtc8Bucket(step.billingMs);
    let hourEntry = hourMap.get(bucket.bucket_start_ms);
    if (!hourEntry) {
      hourEntry = {
        bucket_hour: bucket.bucket_hour,
        bucket_start_ms: bucket.bucket_start_ms,
        report_date: bucket.report_date,
        sessionSet: new Set(),
        models: new Map(),
      };
      hourMap.set(bucket.bucket_start_ms, hourEntry);
    }

    if (step.cascadeId) {
      hourEntry.sessionSet.add(step.cascadeId);
    }

    const priced = priceStep(step, catalog);
    const callsDelta = Math.max(1, Math.floor(Number(step.callsOverride) || 1));
    const inputTokens = Math.max(0, Math.floor(Number(step.inputTokens) || 0));
    const cacheReadTokens = Math.max(0, Math.floor(Number(step.cacheReadTokens) || 0));
    const outputTokens = Math.max(0, Math.floor(Number(step.outputTokens) || 0));
    const thinkingTokens = Math.min(
      Math.max(0, Math.floor(Number(step.thinkingTokens) || 0)),
      outputTokens
    );
    const totalTokens = inputTokens + cacheReadTokens + outputTokens;

    let modelEntry = hourEntry.models.get(priced.modelId);
    if (!modelEntry) {
      modelEntry = {
        model_id: priced.modelId,
        model_short: priced.modelShort,
        pool_key: priced.poolKey,
        calls: 0,
        input_tokens: 0,
        cache_read_tokens: 0,
        output_tokens: 0,
        thinking_tokens: 0,
        total_tokens: 0,
        cost_usd: 0,
        saved_cost_usd: 0,
        unpriced_calls: 0,
      };
      hourEntry.models.set(priced.modelId, modelEntry);
    }

    modelEntry.calls += callsDelta;
    modelEntry.input_tokens += inputTokens;
    modelEntry.cache_read_tokens += cacheReadTokens;
    modelEntry.output_tokens += outputTokens;
    modelEntry.thinking_tokens += thinkingTokens;
    modelEntry.total_tokens += totalTokens;
    modelEntry.cost_usd += priced.costUsd;
    modelEntry.saved_cost_usd += priced.savedCostUsd;
    if (!priced.priced) {
      modelEntry.unpriced_calls += callsDelta;
    }
  }

  const hourly = [];
  const sortedBuckets = Array.from(hourMap.values()).sort(
    (a, b) => a.bucket_start_ms - b.bucket_start_ms
  );

  for (const h of sortedBuckets) {
    const models = Array.from(h.models.values())
      .map((m) => ({
        model_id: m.model_id,
        model_short: m.model_short,
        pool_key: m.pool_key,
        calls: m.calls,
        input_tokens: m.input_tokens,
        cache_read_tokens: m.cache_read_tokens,
        output_tokens: m.output_tokens,
        thinking_tokens: m.thinking_tokens,
        total_tokens: m.total_tokens,
        cost_usd: round6(m.cost_usd),
        saved_cost_usd: round6(m.saved_cost_usd),
        unpriced_calls: m.unpriced_calls,
      }))
      .sort(
        (a, b) =>
          b.cost_usd - a.cost_usd ||
          b.total_tokens - a.total_tokens ||
          a.model_id.localeCompare(b.model_id)
      );

    // Accounting invariant: hour totals MUST equal the exact sum of models[]
    let calls = 0;
    let inputTokens = 0;
    let cacheReadTokens = 0;
    let outputTokens = 0;
    let thinkingTokens = 0;
    let totalTokens = 0;
    let costUsd = 0;
    let savedCostUsd = 0;
    let unpricedCalls = 0;

    for (const m of models) {
      calls += m.calls;
      inputTokens += m.input_tokens;
      cacheReadTokens += m.cache_read_tokens;
      outputTokens += m.output_tokens;
      thinkingTokens += m.thinking_tokens;
      totalTokens += m.total_tokens;
      costUsd += m.cost_usd;
      savedCostUsd += m.saved_cost_usd;
      unpricedCalls += m.unpriced_calls;
    }

    hourly.push({
      bucket_hour: h.bucket_hour,
      bucket_start_ms: h.bucket_start_ms,
      report_date: h.report_date,
      totals: {
        calls,
        sessions: h.sessionSet.size,
        input_tokens: inputTokens,
        cache_read_tokens: cacheReadTokens,
        output_tokens: outputTokens,
        thinking_tokens: thinkingTokens,
        total_tokens: totalTokens,
        cost_usd: round6(costUsd),
        saved_cost_usd: round6(savedCostUsd),
        unpriced_calls: unpricedCalls,
      },
      models,
    });
  }

  return hourly;
}

const SAFE_RATE_SOURCE_REGEX = /^[a-z0-9_-]{1,32}$/;
const SAFE_SERIES_KEY_REGEX = /^[a-z0-9][a-z0-9-]{1,63}$/;
const SAFE_MODEL_LABEL_REGEX = /^[A-Za-z0-9 ._()&-]{1,64}$/;
const MAX_MODEL_MULTIPLIERS = 32;
const MIN_MODEL_MULTIPLIER = 0.1;
const MAX_MODEL_MULTIPLIER = 20;
const MIN_MODEL_MULTIPLIER_SAMPLES = 5;
const MAX_MODEL_MULTIPLIER_SAMPLES = 10000000;

function sanitizeBoundedUsd(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return null;
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1 || n > 1000000) return null;
  return Math.round(n * 1e4) / 1e4;
}

function sanitizePositiveRate(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return null;
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > 1000000) return null;
  return Math.round(n * 1e6) / 1e6;
}

function sanitizeNonNegIntOrNull(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return null;
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.floor(n);
}

function sanitizeRateSource(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return SAFE_RATE_SOURCE_REGEX.test(normalized) ? normalized : null;
}

function sanitizeModelMultipliers(rawList) {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const bySeries = new Map();
  for (const item of rawList) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const seriesKey = typeof item.series_key === 'string' ? item.series_key.trim().toLowerCase() : '';
    if (!SAFE_SERIES_KEY_REGEX.test(seriesKey)) continue;
    const modelLabel = typeof item.model_label === 'string' ? item.model_label.trim() : '';
    if (!SAFE_MODEL_LABEL_REGEX.test(modelLabel)) continue;

    if (
      item.multiplier === null ||
      item.multiplier === undefined ||
      item.multiplier === '' ||
      typeof item.multiplier === 'boolean'
    ) {
      continue;
    }
    const multNum = Number(item.multiplier);
    if (!Number.isFinite(multNum) || multNum < MIN_MODEL_MULTIPLIER || multNum > MAX_MODEL_MULTIPLIER) {
      continue;
    }
    const multiplier = Math.round(multNum * 100) / 100;

    if (
      item.samples === null ||
      item.samples === undefined ||
      item.samples === '' ||
      typeof item.samples === 'boolean'
    ) {
      continue;
    }
    const samplesNum = Number(item.samples);
    if (
      !Number.isInteger(samplesNum) ||
      samplesNum < MIN_MODEL_MULTIPLIER_SAMPLES ||
      samplesNum > MAX_MODEL_MULTIPLIER_SAMPLES
    ) {
      continue;
    }

    const prev = bySeries.get(seriesKey);
    if (!prev || samplesNum > prev.samples) {
      bySeries.set(seriesKey, {
        series_key: seriesKey,
        model_label: modelLabel,
        multiplier,
        samples: samplesNum,
      });
    }
  }
  return Array.from(bySeries.values())
    .sort((a, b) => (a.series_key < b.series_key ? -1 : a.series_key > b.series_key ? 1 : 0))
    .slice(0, MAX_MODEL_MULTIPLIERS);
}

function sanitizeRateEstimate(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const eq5h = sanitizeBoundedUsd(raw.eq_full_5h_usd);
  const eqWeekly = sanitizeBoundedUsd(raw.eq_full_weekly_usd);
  const modelMultipliers = sanitizeModelMultipliers(raw.model_multipliers);
  if (eq5h === null && eqWeekly === null && modelMultipliers.length === 0) return null;

  const result = {
    eq_full_5h_usd: eq5h,
    eq_full_weekly_usd: eqWeekly,
    rate_5h_pct_per_usd: eq5h !== null ? sanitizePositiveRate(raw.rate_5h_pct_per_usd) : null,
    rate_weekly_pct_per_usd: eqWeekly !== null ? sanitizePositiveRate(raw.rate_weekly_pct_per_usd) : null,
    samples_5h: eq5h !== null ? sanitizeNonNegIntOrNull(raw.samples_5h) : null,
    samples_weekly: eqWeekly !== null ? sanitizeNonNegIntOrNull(raw.samples_weekly) : null,
    source_5h: eq5h !== null ? sanitizeRateSource(raw.source_5h) : null,
    source_weekly: eqWeekly !== null ? sanitizeRateSource(raw.source_weekly) : null,
  };
  if (modelMultipliers.length > 0) {
    result.model_multipliers = modelMultipliers;
  }
  return result;
}

function sanitizeQuotaSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const tier = raw.tier
    ? {
        tier_id: raw.tier.tier_id ?? null,
        tier_name: raw.tier.tier_name ?? null,
        tier_multiplier: raw.tier.tier_multiplier ?? null,
        plan_name: raw.tier.plan_name ?? null,
      }
    : {
        tier_id: null,
        tier_name: null,
        tier_multiplier: null,
        plan_name: null,
      };

  const pools = Array.isArray(raw.pools)
    ? raw.pools
        .filter((p) => p && (p.pool_key === 'gemini' || p.pool_key === 'claude_gpt'))
        .map((p) => {
          const sanitizedPool = {
            pool_key: p.pool_key,
            pool_family: p.pool_key === 'gemini' ? 'Gemini' : 'Claude & GPT',
            remaining_5h_pct: p.remaining_5h_pct ?? null,
            reset_5h_ms: p.reset_5h_ms ?? null,
            remaining_weekly_pct: p.remaining_weekly_pct ?? null,
            reset_weekly_ms: p.reset_weekly_ms ?? null,
            recent_points: Array.isArray(p.recent_points)
              ? p.recent_points.map((pt) => [pt[0], pt[1], pt[2]])
              : [],
          };
          const rateEstimate = sanitizeRateEstimate(p.rate_estimate);
          if (rateEstimate) {
            sanitizedPool.rate_estimate = rateEstimate;
          }
          return sanitizedPool;
        })
    : [];

  return {
    observed_at_ms: clampNonNegSafeEpoch(raw.observed_at_ms),
    is_stale: Boolean(raw.is_stale),
    tier,
    pools,
  };
}

export function buildIngestPayload({
  device,
  syncWindow,
  hourly = [],
  quotaSnapshot = null,
  sentAtMs = Date.now(),
}) {
  // Strict field allowlist per protocol-v1.md §1.3 & §4.2
  const payload = {
    schema_version: SCHEMA_VERSION,
    sent_at_ms: clampNonNegSafeEpoch(sentAtMs),
    device: {
      device_id: String(device.device_id),
      device_label: String(device.device_label ?? '').trim().slice(0, 128) || 'Unknown-Device',
      os: String(device.os),
      is_ephemeral: Boolean(device.is_ephemeral),
      account_mode:
        device.account_mode === 'assumed_single_account'
          ? 'assumed_single_account'
          : 'verified_account',
      collector_version: String(device.collector_version),
      usage_monitor_version: device.usage_monitor_version
        ? String(device.usage_monitor_version).trim().slice(0, 64) || null
        : null,
      sync_status: ['ok', 'stale_quota', 'schema_warn', 'cli_fallback'].includes(
        device.sync_status
      )
        ? device.sync_status
        : 'ok',
      sync_note: device.sync_note ? String(device.sync_note).slice(0, 240) : null,
    },
    sync_window: {
      timezone: DEFAULT_TIMEZONE,
      from_bucket_ms: Math.floor(syncWindow.from_bucket_ms),
      to_bucket_ms: Math.floor(syncWindow.to_bucket_ms),
    },
    hourly: hourly.map((h) => ({
      bucket_hour: h.bucket_hour,
      bucket_start_ms: h.bucket_start_ms,
      report_date: h.report_date,
      totals: {
        calls: h.totals.calls,
        sessions: h.totals.sessions,
        input_tokens: h.totals.input_tokens,
        cache_read_tokens: h.totals.cache_read_tokens,
        output_tokens: h.totals.output_tokens,
        thinking_tokens: h.totals.thinking_tokens,
        total_tokens: h.totals.total_tokens,
        cost_usd: h.totals.cost_usd,
        saved_cost_usd: h.totals.saved_cost_usd,
        unpriced_calls: h.totals.unpriced_calls,
      },
      models: h.models.map((m) => ({
        model_id: String(m.model_id ?? '').trim().slice(0, 128) || 'unknown',
        model_short: String(m.model_short ?? '').trim().slice(0, 64) || 'unknown',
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
      })),
    })),
    quota_snapshot: sanitizeQuotaSnapshot(quotaSnapshot),
  };

  return payload;
}

export function assertNoPiiLeak(payload, { forbiddenEmails = [], forbiddenStrings = [] } = {}) {
  const violations = [];
  const lowerForbidden = [
    ...forbiddenEmails.map((s) => String(s || '').trim().toLowerCase()),
    ...forbiddenStrings.map((s) => String(s || '').trim().toLowerCase()),
  ].filter((s) => s.length >= 3);

  const inspect = (value, pathStr) => {
    if (value === null || value === undefined) return;
    if (typeof value === 'string') {
      if (EMAIL_PATTERN.test(value)) {
        violations.push(`Email pattern detected at ${pathStr}`);
      }
      if (LOCAL_PATH_PATTERN.test(value)) {
        violations.push(`Local filesystem path detected at ${pathStr}`);
      }
      const lower = value.toLowerCase();
      for (const secret of lowerForbidden) {
        if (lower.includes(secret)) {
          violations.push(`Forbidden string detected at ${pathStr}`);
        }
      }
      return;
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        inspect(value[i], `${pathStr}[${i}]`);
      }
      return;
    }
    if (typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) {
        if (FORBIDDEN_KEYS.has(k.toLowerCase())) {
          violations.push(`Forbidden key "${k}" at ${pathStr}.${k}`);
        }
        inspect(v, `${pathStr}.${k}`);
      }
    }
  };

  inspect(payload, '$');

  if (violations.length > 0) {
    const err = new Error(`PII redaction guard blocked outbound payload: ${violations.join('; ')}`);
    err.code = 'PII_VIOLATION';
    err.violations = violations;
    throw err;
  }
  return true;
}

export function chunkPayloadHourly(payload, maxHourly = MAX_HOURLY_PER_REQUEST) {
  const hourly = Array.isArray(payload.hourly) ? payload.hourly : [];
  if (hourly.length <= maxHourly) {
    return [payload];
  }

  const chunks = [];
  for (let i = 0; i < hourly.length; i += maxHourly) {
    const slice = hourly.slice(i, i + maxHourly);
    const isLast = i + maxHourly >= hourly.length;
    chunks.push({
      ...payload,
      sync_window: {
        ...payload.sync_window,
        from_bucket_ms: slice[0].bucket_start_ms,
        to_bucket_ms: slice[slice.length - 1].bucket_start_ms,
      },
      hourly: slice,
      // Attach quota_snapshot only on the final chunk to avoid redundant quota evaluations
      quota_snapshot: isLast ? payload.quota_snapshot : null,
    });
  }
  return chunks;
}

export function summarizePayload(payload) {
  let calls = 0;
  let totalTokens = 0;
  let costUsd = 0;
  let savedCostUsd = 0;
  let unpricedCalls = 0;
  for (const h of payload.hourly || []) {
    calls += h.totals.calls;
    totalTokens += h.totals.total_tokens;
    costUsd += h.totals.cost_usd;
    savedCostUsd += h.totals.saved_cost_usd;
    unpricedCalls += h.totals.unpriced_calls;
  }
  return {
    hours: (payload.hourly || []).length,
    calls,
    total_tokens: totalTokens,
    cost_usd: round6(costUsd),
    saved_cost_usd: round6(savedCostUsd),
    unpriced_calls: unpricedCalls,
    quota_pools: (payload.quota_snapshot?.pools || []).map((p) => ({
      pool_key: p.pool_key,
      remaining_5h_pct: p.remaining_5h_pct,
      remaining_weekly_pct: p.remaining_weekly_pct,
      recent_points_count: (p.recent_points || []).length,
      ...(p.rate_estimate
        ? {
            eq_full_5h_usd: p.rate_estimate.eq_full_5h_usd,
            eq_full_weekly_usd: p.rate_estimate.eq_full_weekly_usd,
            ...(Array.isArray(p.rate_estimate.model_multipliers) &&
            p.rate_estimate.model_multipliers.length > 0
              ? { model_multipliers_count: p.rate_estimate.model_multipliers.length }
              : {}),
          }
        : {}),
    })),
    quota_is_stale: payload.quota_snapshot ? payload.quota_snapshot.is_stale : null,
  };
}
