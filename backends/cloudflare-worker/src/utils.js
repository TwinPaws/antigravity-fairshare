export const SERVICE_NAME = 'agy-family-quota-monitor';
export const SCHEMA_VERSION = 1;
export const SERVICE_VERSION = '1.4.1';
export const DEFAULT_LATEST_COLLECTOR_VERSION = '1.4.1';
export const DEFAULT_RELEASE_DOWNLOAD_URL = '';
export const DEFAULT_RELEASE_SHA256 = null;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
export const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
export const DEFAULT_TIMEZONE = 'Asia/Shanghai';
export const DEFAULT_POOL_MODE = 'shared';
export const DEFAULT_TRACKING_START_MS = 1796832000000;
export const QUOTA_STALE_MS = 21600000; // 6 hours
export const MAX_CLOCK_SKEW_MS = 15 * 60_000; // 15 minutes
export const UTC8_OFFSET_MS = 8 * 3600 * 1000; // 28800000 ms
export const HOUR_MS = 3600000;
export const DAY_MS = 86400000;
export const COOLDOWN_MS = 1800000; // 30 minutes
export const AUTH_COOKIE_NAME = 'agy_family_session';
export const SESSION_TTL_SEC = 2592000; // 30 days

export const QUOTA_POOL_KEYS = Object.freeze(['gemini', 'claude_gpt']);
export const MODEL_POOL_KEYS = Object.freeze(['gemini', 'claude_gpt', 'other']);
export const POOL_FAMILY_MAP = Object.freeze({
  gemini: 'Gemini',
  claude_gpt: 'Claude & GPT',
});
export const DEFAULT_POOL_CAPACITIES = Object.freeze({
  gemini: Object.freeze({ eq_full_5h_usd: 600, eq_full_weekly_usd: 2400 }),
  claude_gpt: Object.freeze({ eq_full_5h_usd: 24.6, eq_full_weekly_usd: 49.1 }),
});
export const MIN_CAPACITY_USD = 1;
export const MAX_CAPACITY_USD = 1000000;
export const MIN_QUOTA_SHARES = 0.5;
export const MAX_QUOTA_SHARES = 1000;
export const DEFAULT_QUOTA_SHARES = 5;
export const MIN_MODEL_MULTIPLIER = 0.1;
export const MAX_MODEL_MULTIPLIER = 20;
export const MODEL_MULTIPLIER_WINDOW_MS = 7 * DAY_MS;
export const SERIES_KEY_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;

const MODE_PAREN_SUFFIX_RE =
  /\s*\((?:extra[\s-]*low|xhigh|high|medium|low|minimal|max|thinking|preview|fast)\)\s*$/i;
const SERIES_TIER_SUFFIX_RE =
  /-(?:extra-low|tiered|xhigh|high|medium|low|minimal|max|thinking|preview|worker-agy)$/;
const MODEL_SERIES_ALIASES = Object.freeze({
  'gemini-pro-orchestrator': 'orchestrator-carbon',
  'gemini-pro-orchestrator-neon': 'orchestrator-neon',
  'gemini-pro-orchestrator-argon': 'orchestrator-argon',
  'gemini-helium': 'gemini-4-helium',
  'orchestrator-claude-opus-5-5': 'orchestrator-opus-5-5',
  'claude-opus-5-5-orchestrator': 'orchestrator-opus-5-5',
});

export const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
});

export function apiHeaders(extra = {}) {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
    ...extra,
  };
}

export function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: apiHeaders(extraHeaders),
  });
}

export function errorResponse(status, code, message, extraHeaders = {}) {
  return jsonResponse(
    {
      ok: false,
      error: {
        code,
        message,
      },
    },
    status,
    extraHeaders,
  );
}

export async function readJsonBody(request, maxBytes = 4 * 1024 * 1024) {
  let text;
  try {
    text = await request.text();
  } catch {
    return { ok: false, response: errorResponse(400, 'INVALID_PAYLOAD', 'Failed to read request body') };
  }
  if (text.length > maxBytes) {
    return { ok: false, response: errorResponse(400, 'INVALID_PAYLOAD', 'Request body exceeds maximum size') };
  }
  if (!text.trim()) {
    return { ok: false, response: errorResponse(400, 'INVALID_PAYLOAD', 'Request body must be valid JSON') };
  }
  try {
    const data = JSON.parse(text);
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      return { ok: false, response: errorResponse(400, 'INVALID_PAYLOAD', 'Request body must be a JSON object') };
    }
    return { ok: true, data };
  } catch {
    return { ok: false, response: errorResponse(400, 'INVALID_PAYLOAD', 'Malformed JSON payload') };
  }
}

export function floorHourMs(ms) {
  return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

export function startOfUtc8DayMs(ms) {
  const shifted = ms + UTC8_OFFSET_MS;
  const dayStartShifted = Math.floor(shifted / DAY_MS) * DAY_MS;
  return dayStartShifted - UTC8_OFFSET_MS;
}

export function formatUtc8Date(ms) {
  const d = new Date(ms + UTC8_OFFSET_MS);
  const yyyy = String(d.getUTCFullYear()).padStart(4, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function formatUtc8Hour(ms) {
  const d = new Date(floorHourMs(ms) + UTC8_OFFSET_MS);
  const yyyy = String(d.getUTCFullYear()).padStart(4, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:00`;
}

export function formatUtc8Iso(ms) {
  const d = new Date(ms + UTC8_OFFSET_MS);
  const yyyy = String(d.getUTCFullYear()).padStart(4, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const min = String(d.getUTCMinutes()).padStart(2, '0');
  const sec = String(d.getUTCSeconds()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}T${hh}:${min}:${sec}+08:00`;
}

export function isValidCapacityUsd(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= MIN_CAPACITY_USD && v <= MAX_CAPACITY_USD;
}

export function isValidQuotaShares(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= MIN_QUOTA_SHARES && v <= MAX_QUOTA_SHARES;
}

export function isValidModelMultiplier(v) {
  return (
    typeof v === 'number' &&
    Number.isFinite(v) &&
    v >= MIN_MODEL_MULTIPLIER &&
    v <= MAX_MODEL_MULTIPLIER
  );
}

/**
 * Canonical model series key normalizer (100% aligned with collector):
 *  (a) Strip trailing thinking/mode parentheticals only (keeps e.g. "(Carbon)")
 *  (b) Lowercase and collapse non-[a-z0-9] runs into single '-', trim edge '-'
 *  (c) Normalize historical orchestrator aliases
 *  (d) Repeatedly strip trailing tier suffixes while remaining length >= 3
 */
export function resolveModelSeriesKey(rawModelOrLabel) {
  if (typeof rawModelOrLabel !== 'string') return '';
  let s = rawModelOrLabel.trim();
  if (!s) return '';
  while (MODE_PAREN_SUFFIX_RE.test(s)) {
    s = s.replace(MODE_PAREN_SUFFIX_RE, '').trim();
  }
  s = s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!s) return '';
  if (Object.prototype.hasOwnProperty.call(MODEL_SERIES_ALIASES, s)) {
    s = MODEL_SERIES_ALIASES[s];
  }
  while (SERIES_TIER_SUFFIX_RE.test(s)) {
    const stripped = s.replace(SERIES_TIER_SUFFIX_RE, '');
    if (stripped.length < 3) break;
    s = stripped;
  }
  if (Object.prototype.hasOwnProperty.call(MODEL_SERIES_ALIASES, s)) {
    s = MODEL_SERIES_ALIASES[s];
  }
  return s;
}

export function computeMedian(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

export function resolveModelWeightRow(row) {
  const overrideRaw = row?.override_multiplier != null ? Number(row.override_multiplier) : null;
  const overrideMult = overrideRaw != null && isValidModelMultiplier(overrideRaw) ? roundTo(overrideRaw, 2) : null;
  const autoRaw = row?.auto_multiplier != null ? Number(row.auto_multiplier) : null;
  const autoMult = autoRaw != null && isValidModelMultiplier(autoRaw) ? roundTo(autoRaw, 2) : null;

  let effectiveMult = 1;
  let source = 'default';
  if (overrideMult != null) {
    effectiveMult = overrideMult;
    source = 'manual_override';
  } else if (autoMult != null) {
    effectiveMult = autoMult;
    source = 'calibrated';
  }

  return {
    pool_key: row.pool_key,
    series_key: row.series_key,
    model_label: row.model_label || row.series_key,
    effective_multiplier: effectiveMult,
    auto_multiplier: autoMult,
    override_multiplier: overrideMult,
    source,
    auto_samples: Number(row?.auto_samples || 0),
    auto_device_count: Number(row?.auto_device_count || 0),
    auto_observed_at_ms: Number(row?.auto_observed_at_ms || 0),
  };
}

export function resolvePoolCapacity(poolKey, capRow) {
  const fallback = DEFAULT_POOL_CAPACITIES[poolKey] || { eq_full_5h_usd: 100, eq_full_weekly_usd: 100 };
  const default5h =
    isValidCapacityUsd(Number(capRow?.default_eq_full_5h_usd))
      ? Number(capRow.default_eq_full_5h_usd)
      : fallback.eq_full_5h_usd;
  const defaultWeekly =
    isValidCapacityUsd(Number(capRow?.default_eq_full_weekly_usd))
      ? Number(capRow.default_eq_full_weekly_usd)
      : fallback.eq_full_weekly_usd;

  const override5h =
    capRow?.override_eq_full_5h_usd != null && isValidCapacityUsd(Number(capRow.override_eq_full_5h_usd))
      ? Number(capRow.override_eq_full_5h_usd)
      : null;
  const overrideWeekly =
    capRow?.override_eq_full_weekly_usd != null && isValidCapacityUsd(Number(capRow.override_eq_full_weekly_usd))
      ? Number(capRow.override_eq_full_weekly_usd)
      : null;

  const auto5h =
    capRow?.auto_eq_full_5h_usd != null && isValidCapacityUsd(Number(capRow.auto_eq_full_5h_usd))
      ? Number(capRow.auto_eq_full_5h_usd)
      : null;
  const autoWeekly =
    capRow?.auto_eq_full_weekly_usd != null && isValidCapacityUsd(Number(capRow.auto_eq_full_weekly_usd))
      ? Number(capRow.auto_eq_full_weekly_usd)
      : null;

  let effective5h = default5h;
  let source5h = 'default_baseline';
  if (override5h != null) {
    effective5h = override5h;
    source5h = 'manual_override';
  } else if (auto5h != null) {
    effective5h = auto5h;
    source5h = 'calibrated';
  }

  let effectiveWeekly = defaultWeekly;
  let sourceWeekly = 'default_baseline';
  if (overrideWeekly != null) {
    effectiveWeekly = overrideWeekly;
    sourceWeekly = 'manual_override';
  } else if (autoWeekly != null) {
    effectiveWeekly = autoWeekly;
    sourceWeekly = 'calibrated';
  }

  return {
    pool_key: poolKey,
    pool_family: POOL_FAMILY_MAP[poolKey] || poolKey,
    default_eq_full_5h_usd: default5h,
    default_eq_full_weekly_usd: defaultWeekly,
    auto_eq_full_5h_usd: auto5h,
    auto_eq_full_weekly_usd: autoWeekly,
    auto_source_5h: capRow?.auto_source_5h ?? null,
    auto_source_weekly: capRow?.auto_source_weekly ?? null,
    auto_samples_5h: Number(capRow?.auto_samples_5h || 0),
    auto_samples_weekly: Number(capRow?.auto_samples_weekly || 0),
    auto_observed_at_ms: Number(capRow?.auto_observed_at_ms || 0),
    auto_reported_by: capRow?.auto_reported_by ?? null,
    override_eq_full_5h_usd: override5h,
    override_eq_full_weekly_usd: overrideWeekly,
    effective_eq_full_5h_usd: effective5h,
    effective_eq_full_weekly_usd: effectiveWeekly,
    source_5h: source5h,
    source_weekly: sourceWeekly,
    updated_at: Number(capRow?.updated_at || 0),
  };
}

export function roundTo(value, decimals = 1) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function roundUsd(value) {
  return roundTo(value, 6);
}

export function isNonNegFinite(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

export function isNonNegInt(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

export function normalizeSemver(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^v/i, '');
  if (!cleaned || cleaned.length > 32) return null;
  return SEMVER_RE.test(cleaned) ? cleaned : null;
}

export function compareSemver(a, b) {
  const na = normalizeSemver(a);
  const nb = normalizeSemver(b);
  if (!na || !nb) return 0;
  const [coreA, preA] = na.split('-', 2);
  const [coreB, preB] = nb.split('-', 2);
  const partsA = coreA.split('.').map(Number);
  const partsB = coreB.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (partsA[i] !== partsB[i]) return partsA[i] > partsB[i] ? 1 : -1;
  }
  if (Boolean(preA) !== Boolean(preB)) return preA ? -1 : 1;
  return 0;
}

export function normalizeReleaseUrl(raw) {
  if (raw === null || raw === '') return '';
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.length > 512 || /[\s\u0000-\u001f\u007f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || !parsed.hostname) return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.href.length > 512) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function normalizeReleaseSha256(raw) {
  if (raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    return { ok: true, value: null };
  }
  if (typeof raw !== 'string') {
    return { ok: false };
  }
  const hex = raw.trim().replace(/^sha256:/i, '').trim().toLowerCase();
  if (!SHA256_HEX_RE.test(hex)) {
    return { ok: false };
  }
  return { ok: true, value: hex };
}

export async function loadAppSettings(env) {
  const defaults = {
    timezone: env?.GROUP_TIMEZONE || DEFAULT_TIMEZONE,
    pool_mode: env?.DEFAULT_POOL_MODE || DEFAULT_POOL_MODE,
    tracking_start_ms: DEFAULT_TRACKING_START_MS,
    latest_collector_version: DEFAULT_LATEST_COLLECTOR_VERSION,
    release_download_url: DEFAULT_RELEASE_DOWNLOAD_URL,
    release_sha256: DEFAULT_RELEASE_SHA256,
  };
  if (!env?.DB) return defaults;
  try {
    const res = await env.DB.prepare('SELECT key, value FROM app_settings').all();
    const rows = res?.results || [];
    for (const row of rows) {
      if (row.key === 'timezone' && row.value) {
        defaults.timezone = String(row.value);
      } else if (row.key === 'pool_mode' && (row.value === 'shared' || row.value === 'per_member')) {
        defaults.pool_mode = row.value;
      } else if (row.key === 'tracking_start_ms') {
        const parsed = Number(row.value);
        if (Number.isFinite(parsed) && parsed > 0) {
          defaults.tracking_start_ms = parsed;
        }
      } else if (row.key === 'latest_collector_version') {
        const ver = normalizeSemver(String(row.value || ''));
        if (ver && compareSemver(ver, defaults.latest_collector_version) > 0) {
          defaults.latest_collector_version = ver;
        }
      } else if (row.key === 'release_download_url') {
        const url = normalizeReleaseUrl(String(row.value ?? ''));
        if (url !== null) defaults.release_download_url = url;
      } else if (row.key === 'release_sha256') {
        const parsedSha = normalizeReleaseSha256(
          row.value === null || row.value === undefined ? '' : String(row.value),
        );
        if (parsedSha.ok) defaults.release_sha256 = parsedSha.value;
      }
    }
  } catch {
    // Fall back to defaults if app_settings is unavailable
  }
  return defaults;
}
