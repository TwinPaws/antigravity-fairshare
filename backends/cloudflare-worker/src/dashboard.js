import { ensureActiveCycle } from './cycles.js';
import {
  DAY_MS,
  DEFAULT_QUOTA_SHARES,
  HOUR_MS,
  POOL_FAMILY_MAP,
  QUOTA_POOL_KEYS,
  QUOTA_STALE_MS,
  errorResponse,
  floorHourMs,
  formatUtc8Date,
  formatUtc8Hour,
  isValidModelMultiplier,
  jsonResponse,
  loadAppSettings,
  resolveModelSeriesKey,
  resolveModelWeightRow,
  resolvePoolCapacity,
  roundTo,
  roundUsd,
  startOfUtc8DayMs,
} from './utils.js';

const VALID_RANGES = new Set(['cycle', '5h', 'today', '7d', '30d']);
const VALID_POOLS = new Set(['all', 'gemini', 'claude_gpt']);
const VALID_POOL_MODES = new Set(['shared', 'per_member']);
const SHARED_MEMBER_ID = '__shared__';

function calcCacheHitPct(inputTokens, cacheReadTokens) {
  const denom = inputTokens + cacheReadTokens;
  if (denom <= 0) return 0;
  return roundTo((cacheReadTokens / denom) * 100, 1);
}

function calcSharePct(part, total) {
  if (total <= 0) return 0;
  return roundTo((part / total) * 100, 1);
}

function formatCycleRow(row) {
  if (!row) return null;
  return {
    cycle_id: row.cycle_id,
    scope_type: row.scope_type,
    member_id: row.member_id,
    pool_key: row.pool_key,
    cycle_number: row.cycle_number,
    cycle_start_ms: row.cycle_start_ms,
    expected_reset_ms: row.expected_reset_ms ?? null,
    cycle_end_ms: row.cycle_end_ms ?? null,
    open_reason: row.open_reason,
    prev_remaining_pct: row.prev_remaining_pct ?? null,
    new_remaining_pct: row.new_remaining_pct ?? null,
    note: row.note ?? null,
  };
}

function isSnapshotStale(row, nowMs) {
  if (!row) return true;
  if (Number(row.is_stale) === 1) return true;
  const observed = Number(row.observed_at_ms) || 0;
  if (observed <= 0) return true;
  return nowMs - observed > QUOTA_STALE_MS;
}

/**
 * Collapses multiple ephemeral Colab container rows per (member_id, device_label)
 * into a single summary entry with freshest last_seen_at and ephemeral_session_count.
 */
function collapseDevices(rawDevices) {
  const persistent = [];
  const ephemeralGroups = new Map();

  for (const row of rawDevices) {
    const isEph = Number(row.is_ephemeral) === 1;
    if (!isEph) {
      persistent.push({
        member_id: row.member_id,
        display_name: row.display_name,
        device_id: row.device_id,
        device_label: row.device_label,
        os: row.os,
        is_ephemeral: false,
        ephemeral_session_count: 1,
        account_mode: row.account_mode,
        collector_version: row.collector_version,
        usage_monitor_version: row.usage_monitor_version ?? null,
        last_seen_at: row.last_seen_at,
        last_sync_status: row.last_sync_status,
        last_sync_note: row.last_sync_note ?? null,
      });
      continue;
    }

    const groupKey = `${row.member_id}\u0000${row.device_label}`;
    const existing = ephemeralGroups.get(groupKey);
    if (!existing) {
      ephemeralGroups.set(groupKey, {
        member_id: row.member_id,
        display_name: row.display_name,
        device_id: row.device_id,
        device_label: row.device_label,
        os: row.os,
        is_ephemeral: true,
        ephemeral_session_count: 1,
        account_mode: row.account_mode,
        collector_version: row.collector_version,
        usage_monitor_version: row.usage_monitor_version ?? null,
        last_seen_at: row.last_seen_at,
        last_sync_status: row.last_sync_status,
        last_sync_note: row.last_sync_note ?? null,
      });
    } else {
      existing.ephemeral_session_count += 1;
      if (row.last_seen_at > existing.last_seen_at) {
        existing.device_id = row.device_id;
        existing.os = row.os;
        existing.account_mode = row.account_mode;
        existing.collector_version = row.collector_version;
        existing.usage_monitor_version = row.usage_monitor_version ?? null;
        existing.last_seen_at = row.last_seen_at;
        existing.last_sync_status = row.last_sync_status;
        existing.last_sync_note = row.last_sync_note ?? null;
      }
    }
  }

  const combined = [...persistent, ...ephemeralGroups.values()];
  combined.sort((a, b) => {
    if (b.last_seen_at !== a.last_seen_at) return b.last_seen_at - a.last_seen_at;
    if (a.member_id !== b.member_id) return a.member_id.localeCompare(b.member_id);
    return a.device_label.localeCompare(b.device_label);
  });
  return combined;
}

function buildLowestPool(sharedPools) {
  const candidates = [];
  for (const sp of sharedPools) {
    if (sp.remaining_5h_pct != null) {
      candidates.push({
        pool_key: sp.pool_key,
        pool_family: sp.pool_family,
        window_type: '5h',
        remaining_pct: sp.remaining_5h_pct,
        reset_ms: sp.reset_5h_ms ?? null,
        is_stale: sp.is_stale,
      });
    }
    if (sp.remaining_weekly_pct != null) {
      candidates.push({
        pool_key: sp.pool_key,
        pool_family: sp.pool_family,
        window_type: 'weekly',
        remaining_pct: sp.remaining_weekly_pct,
        reset_ms: sp.reset_weekly_ms ?? null,
        is_stale: sp.is_stale,
      });
    }
  }
  if (candidates.length === 0) return null;

  const fresh = candidates.filter((c) => !c.is_stale);
  const poolToCheck = fresh.length > 0 ? fresh : candidates;
  poolToCheck.sort((a, b) => {
    if (a.remaining_pct !== b.remaining_pct) return a.remaining_pct - b.remaining_pct;
    if (a.window_type !== b.window_type) return a.window_type === '5h' ? -1 : 1;
    return a.pool_key.localeCompare(b.pool_key);
  });

  const best = poolToCheck[0];
  return {
    pool_key: best.pool_key,
    pool_family: best.pool_family,
    window_type: best.window_type,
    remaining_pct: best.remaining_pct,
    reset_ms: best.reset_ms,
  };
}

/**
 * GET /api/v1/dashboard/summary (Auth: Viewer or Admin Cookie/Bearer)
 */
export async function handleDashboardSummary(request, env, nowMs = Date.now(), auth = null) {
  const url = new URL(request.url);
  const settings = await loadAppSettings(env);

  const rangeParam = url.searchParams.get('range') || 'cycle';
  if (!VALID_RANGES.has(rangeParam)) {
    return errorResponse(400, 'INVALID_PAYLOAD', "range must be one of 'cycle', '5h', 'today', '7d', '30d'");
  }

  const poolParam = url.searchParams.get('pool') || 'all';
  if (!VALID_POOLS.has(poolParam)) {
    return errorResponse(400, 'INVALID_PAYLOAD', "pool must be one of 'all', 'gemini', 'claude_gpt'");
  }

  const poolModeParam = url.searchParams.get('pool_mode') || settings.pool_mode;
  if (!VALID_POOL_MODES.has(poolModeParam)) {
    return errorResponse(400, 'INVALID_PAYLOAD', "pool_mode must be 'shared' or 'per_member'");
  }

  const cycleIdRaw = url.searchParams.get('cycle_id');
  let selectedCycle = null;
  if (cycleIdRaw !== null && cycleIdRaw !== '') {
    if (!/^\d+$/.test(cycleIdRaw)) {
      return errorResponse(400, 'INVALID_PAYLOAD', 'cycle_id must be a positive integer');
    }
    const cycleIdNum = Number(cycleIdRaw);
    if (!Number.isSafeInteger(cycleIdNum) || cycleIdNum < 1) {
      return errorResponse(400, 'INVALID_PAYLOAD', 'cycle_id must be a positive integer');
    }
    selectedCycle = await env.DB.prepare('SELECT * FROM quota_cycles WHERE cycle_id = ?')
      .bind(cycleIdNum)
      .first();
    if (!selectedCycle) {
      return errorResponse(404, 'NOT_FOUND', `Cycle ${cycleIdNum} not found`);
    }
  }

  // Ensure shared active cycles exist
  const [activeGemini, activeClaude] = await Promise.all([
    ensureActiveCycle(env.DB, 'shared', SHARED_MEMBER_ID, 'gemini', settings.tracking_start_ms),
    ensureActiveCycle(env.DB, 'shared', SHARED_MEMBER_ID, 'claude_gpt', settings.tracking_start_ms),
  ]);
  const sharedActiveCycles = {
    gemini: activeGemini,
    claude_gpt: activeClaude,
  };

  // Load core metadata tables in parallel
  const [
    membersRes,
    sharedQuotaRes,
    memberQuotaRes,
    devicesRes,
    cyclesRes,
    memberCyclesRes,
    capacityRes,
    weightsRes,
  ] = await Promise.all([
    env.DB.prepare(
      `SELECT member_id, display_name, avatar_color, quota_shares, active
       FROM members
       ORDER BY created_at ASC, member_id ASC`,
    ).all(),
    env.DB.prepare(
      `SELECT s.*, m.display_name AS reported_by_display_name, d.device_label AS reported_by_device_label
       FROM shared_quota_state s
       LEFT JOIN members m ON m.member_id = s.reported_by_member
       LEFT JOIN devices d ON d.member_id = s.reported_by_member AND d.device_id = s.reported_by_device`,
    ).all(),
    env.DB.prepare(
      `SELECT mq.*
       FROM member_quota_snapshots mq
       INNER JOIN members m ON m.member_id = mq.member_id
       WHERE m.active = 1`,
    ).all(),
    env.DB.prepare(
      `SELECT d.*, m.display_name, m.active AS member_active
       FROM devices d
       INNER JOIN members m ON m.member_id = d.member_id`,
    ).all(),
    env.DB.prepare(
      `SELECT cycle_id, scope_type, member_id, pool_key, cycle_number,
              cycle_start_ms, expected_reset_ms, cycle_end_ms, open_reason, note
       FROM quota_cycles
       WHERE scope_type = ?
       ORDER BY cycle_start_ms DESC, cycle_id DESC
       LIMIT 100`,
    )
      .bind(poolModeParam === 'per_member' ? 'member' : 'shared')
      .all(),
    poolModeParam === 'per_member'
      ? env.DB.prepare(
          `SELECT * FROM quota_cycles WHERE scope_type = 'member' AND cycle_end_ms IS NULL`,
        ).all()
      : Promise.resolve({ results: [] }),
    env.DB.prepare(`SELECT * FROM pool_capacity_state`)
      .all()
      .catch(() => ({ results: [] })),
    env.DB.prepare(
      `SELECT pool_key, series_key, model_label,
              auto_multiplier, auto_samples, auto_device_count, auto_observed_at_ms,
              override_multiplier
       FROM model_quota_weights
       ORDER BY pool_key ASC, series_key ASC`,
    )
      .all()
      .catch(() => ({ results: [] })),
  ]);

  const allMembersList = membersRes?.results || [];
  const membersList = allMembersList.filter((m) => Number(m.active) === 1);
  const allMemberById = new Map(allMembersList.map((m) => [m.member_id, m]));
  const memberById = new Map(membersList.map((m) => [m.member_id, m]));

  const totalActiveShares = membersList.reduce((sum, m) => {
    const shares = Number(m.quota_shares);
    return sum + (Number.isFinite(shares) && shares > 0 ? shares : DEFAULT_QUOTA_SHARES);
  }, 0);

  const capacityByPool = new Map();
  for (const row of capacityRes?.results || []) {
    capacityByPool.set(row.pool_key, row);
  }

  const currentWeightsByPool = new Map([
    ['gemini', new Map()],
    ['claude_gpt', new Map()],
  ]);
  for (const row of weightsRes?.results || []) {
    if (!currentWeightsByPool.has(row.pool_key)) continue;
    const resolved = resolveModelWeightRow(row);
    currentWeightsByPool.get(row.pool_key).set(resolved.series_key, resolved);
  }

  const isClosedSelectedCycle = Boolean(selectedCycle && selectedCycle.cycle_end_ms != null);
  let closedCycleWeightsMap = null;
  if (
    isClosedSelectedCycle &&
    typeof selectedCycle.weights_snapshot_json === 'string' &&
    selectedCycle.weights_snapshot_json.trim() !== ''
  ) {
    try {
      const parsed = JSON.parse(selectedCycle.weights_snapshot_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        closedCycleWeightsMap = new Map();
        for (const [k, v] of Object.entries(parsed)) {
          const sk = resolveModelSeriesKey(k);
          const num = Number(v);
          if (sk && isValidModelMultiplier(num)) {
            closedCycleWeightsMap.set(sk, roundTo(num, 2));
          }
        }
      }
    } catch {
      closedCycleWeightsMap = null;
    }
  }

  const resolveEffectiveMultiplier = (poolKey, modelId) => {
    const seriesKey = resolveModelSeriesKey(modelId);
    if (poolKey !== 'gemini' && poolKey !== 'claude_gpt') {
      return { seriesKey, multiplier: 1 };
    }
    if (
      isClosedSelectedCycle &&
      closedCycleWeightsMap !== null &&
      selectedCycle.pool_key === poolKey
    ) {
      const snapMult = seriesKey ? closedCycleWeightsMap.get(seriesKey) : undefined;
      return { seriesKey, multiplier: snapMult !== undefined ? snapMult : 1 };
    }
    const weightRow = seriesKey ? currentWeightsByPool.get(poolKey)?.get(seriesKey) : null;
    return { seriesKey, multiplier: weightRow ? weightRow.effective_multiplier : 1 };
  };

  const sharedQuotaByPool = new Map();
  for (const row of sharedQuotaRes?.results || []) {
    sharedQuotaByPool.set(row.pool_key, row);
  }

  const memberQuotaByMember = new Map();
  for (const row of memberQuotaRes?.results || []) {
    if (!memberQuotaByMember.has(row.member_id)) {
      memberQuotaByMember.set(row.member_id, []);
    }
    memberQuotaByMember.get(row.member_id).push(row);
  }

  const memberActiveCycles = new Map();
  for (const row of memberCyclesRes?.results || []) {
    memberActiveCycles.set(`${row.member_id}\u0000${row.pool_key}`, row);
  }

  // Always compute active-cycle usage per pool for shared_pools[].cycle_usage
  const cycleUsageQueryMin = Math.min(
    floorHourMs(sharedActiveCycles.gemini.cycle_start_ms),
    floorHourMs(sharedActiveCycles.claude_gpt.cycle_start_ms),
  );
  const cycleUsageRes = await env.DB.prepare(
    `SELECT pool_key, bucket_start_ms,
            SUM(calls) AS calls,
            SUM(input_tokens) AS input_tokens,
            SUM(cache_read_tokens) AS cache_read_tokens,
            SUM(output_tokens) AS output_tokens,
            SUM(total_tokens) AS total_tokens,
            SUM(cost_usd) AS cost_usd
     FROM device_hourly_models
     WHERE pool_key IN ('gemini', 'claude_gpt')
       AND bucket_start_ms >= ?
     GROUP BY pool_key, bucket_start_ms`,
  )
    .bind(cycleUsageQueryMin)
    .all();

  const poolCycleUsage = {
    gemini: {
      calls: 0,
      total_tokens: 0,
      uncached_tokens: 0,
      cache_read_tokens: 0,
      output_tokens: 0,
      cost_usd: 0,
    },
    claude_gpt: {
      calls: 0,
      total_tokens: 0,
      uncached_tokens: 0,
      cache_read_tokens: 0,
      output_tokens: 0,
      cost_usd: 0,
    },
  };

  for (const row of cycleUsageRes?.results || []) {
    const pk = row.pool_key;
    const active = sharedActiveCycles[pk];
    if (!active) continue;
    if (row.bucket_start_ms < floorHourMs(active.cycle_start_ms)) continue;
    const acc = poolCycleUsage[pk];
    acc.calls += Number(row.calls) || 0;
    acc.total_tokens += Number(row.total_tokens) || 0;
    acc.uncached_tokens += Number(row.input_tokens) || 0;
    acc.cache_read_tokens += Number(row.cache_read_tokens) || 0;
    acc.output_tokens += Number(row.output_tokens) || 0;
    acc.cost_usd += Number(row.cost_usd) || 0;
  }

  const sharedPools = QUOTA_POOL_KEYS.map((poolKey) => {
    const row = sharedQuotaByPool.get(poolKey) || null;
    const cu = poolCycleUsage[poolKey];
    return {
      pool_key: poolKey,
      pool_family: row?.pool_family || POOL_FAMILY_MAP[poolKey],
      remaining_5h_pct: row?.remaining_5h_pct ?? null,
      reset_5h_ms: row?.reset_5h_ms ?? null,
      remaining_weekly_pct: row?.remaining_weekly_pct ?? null,
      reset_weekly_ms: row?.reset_weekly_ms ?? null,
      tier_name: row?.tier_name ?? null,
      tier_multiplier: row?.tier_multiplier ?? null,
      is_stale: isSnapshotStale(row, nowMs),
      observed_at_ms: row?.observed_at_ms ?? null,
      reported_by_member: row?.reported_by_member ?? null,
      reported_by_display_name: row?.reported_by_display_name ?? null,
      reported_by_device: row?.reported_by_device_label || row?.reported_by_device || null,
      cycle_usage: {
        calls: cu.calls,
        total_tokens: cu.total_tokens,
        uncached_tokens: cu.uncached_tokens,
        cache_read_tokens: cu.cache_read_tokens,
        output_tokens: cu.output_tokens,
        cost_usd: roundUsd(cu.cost_usd),
      },
    };
  });

  // Resolve effective window per range / pool / cycle_id
  let effectiveRange = rangeParam;
  let effectivePool = poolParam;
  let effectiveFromMs;
  let effectiveToMs = nowMs;
  let perPoolWindows = {};
  let scopeMemberFilter = null;

  if (selectedCycle) {
    effectiveRange = 'cycle';
    effectivePool = selectedCycle.pool_key;
    effectiveFromMs = selectedCycle.cycle_start_ms;
    effectiveToMs = selectedCycle.cycle_end_ms ?? nowMs;
    if (selectedCycle.scope_type === 'member' && selectedCycle.member_id !== SHARED_MEMBER_ID) {
      scopeMemberFilter = selectedCycle.member_id;
    }
    perPoolWindows = {
      [selectedCycle.pool_key]: {
        cycle_id: selectedCycle.cycle_id,
        from_ms: selectedCycle.cycle_start_ms,
        to_ms: selectedCycle.cycle_end_ms ?? null,
      },
    };
  } else if (rangeParam === 'cycle') {
    const gFrom = sharedActiveCycles.gemini.cycle_start_ms;
    const cFrom = sharedActiveCycles.claude_gpt.cycle_start_ms;
    perPoolWindows = {
      gemini: {
        cycle_id: sharedActiveCycles.gemini.cycle_id,
        from_ms: gFrom,
        to_ms: null,
      },
      claude_gpt: {
        cycle_id: sharedActiveCycles.claude_gpt.cycle_id,
        from_ms: cFrom,
        to_ms: null,
      },
    };
    if (poolParam === 'gemini') {
      effectiveFromMs = gFrom;
    } else if (poolParam === 'claude_gpt') {
      effectiveFromMs = cFrom;
    } else {
      effectiveFromMs = Math.min(gFrom, cFrom);
    }
  } else if (rangeParam === '5h') {
    const resolve5hStart = (poolKey) => {
      const sq = sharedQuotaByPool.get(poolKey);
      if (
        sq?.reset_5h_ms != null &&
        sq.reset_5h_ms > nowMs &&
        sq.reset_5h_ms <= nowMs + 5 * HOUR_MS + 15 * 60_000
      ) {
        return Math.min(nowMs, floorHourMs(sq.reset_5h_ms - 5 * HOUR_MS));
      }
      return floorHourMs(nowMs - 5 * HOUR_MS);
    };
    const gFrom = resolve5hStart('gemini');
    const cFrom = resolve5hStart('claude_gpt');
    perPoolWindows = {
      gemini: { cycle_id: null, from_ms: gFrom, to_ms: nowMs },
      claude_gpt: { cycle_id: null, from_ms: cFrom, to_ms: nowMs },
    };
    if (poolParam === 'gemini') {
      effectiveFromMs = gFrom;
    } else if (poolParam === 'claude_gpt') {
      effectiveFromMs = cFrom;
    } else {
      effectiveFromMs = Math.min(gFrom, cFrom);
    }
  } else {
    const todayStart = startOfUtc8DayMs(nowMs);
    if (rangeParam === 'today') {
      effectiveFromMs = todayStart;
    } else if (rangeParam === '7d') {
      effectiveFromMs = todayStart - 6 * DAY_MS;
    } else {
      // 30d
      effectiveFromMs = todayStart - 29 * DAY_MS;
    }
    perPoolWindows = {
      gemini: { cycle_id: null, from_ms: effectiveFromMs, to_ms: nowMs },
      claude_gpt: { cycle_id: null, from_ms: effectiveFromMs, to_ms: nowMs },
    };
  }

  // Compute lowest bucket_start_ms to fetch from device_hourly_models
  let queryMinBucketMs = floorHourMs(effectiveFromMs);
  if (poolModeParam === 'per_member' && !selectedCycle && rangeParam === 'cycle') {
    for (const mc of memberActiveCycles.values()) {
      const mcFloor = floorHourMs(mc.cycle_start_ms);
      if (mcFloor < queryMinBucketMs) queryMinBucketMs = mcFloor;
    }
  }

  // Fetch usage rows aggregated across devices for the bounding window
  let usageSql = `
    SELECT bucket_hour, bucket_start_ms, report_date, member_id,
           model_id, model_short, pool_key,
           SUM(calls) AS calls,
           SUM(input_tokens) AS input_tokens,
           SUM(cache_read_tokens) AS cache_read_tokens,
           SUM(output_tokens) AS output_tokens,
           SUM(thinking_tokens) AS thinking_tokens,
           SUM(total_tokens) AS total_tokens,
           SUM(cost_usd) AS cost_usd,
           SUM(saved_cost_usd) AS saved_cost_usd,
           SUM(unpriced_calls) AS unpriced_calls
    FROM device_hourly_models
    WHERE bucket_start_ms >= ?`;
  const bindParams = [queryMinBucketMs];

  if (selectedCycle && selectedCycle.cycle_end_ms != null) {
    usageSql += ' AND bucket_start_ms < ?';
    bindParams.push(selectedCycle.cycle_end_ms);
  }
  if (effectivePool !== 'all') {
    usageSql += ' AND pool_key = ?';
    bindParams.push(effectivePool);
  }
  if (scopeMemberFilter) {
    usageSql += ' AND member_id = ?';
    bindParams.push(scopeMemberFilter);
  }
  usageSql +=
    ' GROUP BY bucket_hour, bucket_start_ms, report_date, member_id, model_id, model_short, pool_key';

  const usageRes = await env.DB.prepare(usageSql).bind(...bindParams).all();
  const rawUsageRows = usageRes?.results || [];

  // Filter rows against exact per-pool (and optional per-member) window bounds
  const rowMatchesWindow = (row) => {
    if (selectedCycle) {
      if (row.pool_key !== selectedCycle.pool_key) return false;
      if (row.bucket_start_ms < floorHourMs(selectedCycle.cycle_start_ms)) return false;
      if (selectedCycle.cycle_end_ms != null && row.bucket_start_ms >= selectedCycle.cycle_end_ms) {
        return false;
      }
      return true;
    }

    if (effectivePool !== 'all' && row.pool_key !== effectivePool) return false;

    if (poolModeParam === 'per_member' && rangeParam === 'cycle') {
      const resolveMemberPoolFrom = (pk) => {
        const mc = memberActiveCycles.get(`${row.member_id}\u0000${pk}`);
        if (mc) return floorHourMs(mc.cycle_start_ms);
        return floorHourMs(sharedActiveCycles[pk]?.cycle_start_ms ?? settings.tracking_start_ms);
      };
      if (row.pool_key === 'gemini' || row.pool_key === 'claude_gpt') {
        return row.bucket_start_ms >= resolveMemberPoolFrom(row.pool_key);
      }
      const minStart = Math.min(
        resolveMemberPoolFrom('gemini'),
        resolveMemberPoolFrom('claude_gpt'),
      );
      return row.bucket_start_ms >= minStart;
    }

    if (row.pool_key === 'gemini' || row.pool_key === 'claude_gpt') {
      const win = perPoolWindows[row.pool_key];
      if (!win) return false;
      if (row.bucket_start_ms < floorHourMs(win.from_ms)) return false;
      if (win.to_ms != null && row.bucket_start_ms > win.to_ms) return false;
      return true;
    }

    // pool_key === 'other' (only included when effectivePool === 'all')
    const minFrom = Math.min(
      floorHourMs(perPoolWindows.gemini.from_ms),
      floorHourMs(perPoolWindows.claude_gpt.from_ms),
    );
    return row.bucket_start_ms >= minFrom;
  };

  // Determine trend granularity
  let granularity = 'day';
  if (effectiveRange === '5h' || effectiveRange === 'today') {
    granularity = 'hour';
  } else if (
    (effectiveRange === 'cycle' || selectedCycle != null) &&
    effectiveToMs - effectiveFromMs < 36 * HOUR_MS
  ) {
    granularity = 'hour';
  }

  // Initialize accumulators
  const totals = {
    total_tokens: 0,
    input_tokens: 0,
    cache_read_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    cost_usd: 0,
    quota_cost_usd: 0,
    saved_cost_usd: 0,
    calls: 0,
    unpriced_calls: 0,
  };

  const memberStatsMap = new Map();
  for (const m of membersList) {
    const shares = Number(m.quota_shares);
    memberStatsMap.set(m.member_id, {
      member_id: m.member_id,
      display_name: m.display_name,
      avatar_color: m.avatar_color,
      active: true,
      quota_shares: Number.isFinite(shares) && shares > 0 ? shares : DEFAULT_QUOTA_SHARES,
      calls: 0,
      input_tokens: 0,
      cache_read_tokens: 0,
      output_tokens: 0,
      thinking_tokens: 0,
      total_tokens: 0,
      cost_usd: 0,
      saved_cost_usd: 0,
      by_pool: {
        gemini: { calls: 0, total_tokens: 0, cost_usd: 0, quota_cost_usd: 0 },
        claude_gpt: { calls: 0, total_tokens: 0, cost_usd: 0, quota_cost_usd: 0 },
        other: { calls: 0, total_tokens: 0, cost_usd: 0, quota_cost_usd: 0 },
      },
    });
  }

  const trendMap = new Map();
  const spansMultipleDays = formatUtc8Date(effectiveFromMs) !== formatUtc8Date(effectiveToMs);

  const ensureTrendBucket = (key, label) => {
    let b = trendMap.get(key);
    if (!b) {
      b = {
        key,
        label,
        total_tokens: 0,
        cost_usd: 0,
        calls: 0,
        by_member: {},
      };
      trendMap.set(key, b);
    }
    return b;
  };

  // Pre-seed continuous trend buckets for clean charts
  if (granularity === 'hour') {
    const startH = floorHourMs(effectiveFromMs);
    const endH = floorHourMs(effectiveToMs);
    const maxSteps = 72;
    if (startH <= endH && (endH - startH) / HOUR_MS <= maxSteps) {
      for (let t = startH; t <= endH; t += HOUR_MS) {
        const key = formatUtc8Hour(t);
        const label = spansMultipleDays ? key.slice(5) : key.slice(11);
        ensureTrendBucket(key, label);
      }
    }
  } else {
    const startD = startOfUtc8DayMs(effectiveFromMs);
    const endD = startOfUtc8DayMs(effectiveToMs);
    const maxDays = 90;
    if (startD <= endD && (endD - startD) / DAY_MS <= maxDays) {
      for (let t = startD; t <= endD; t += DAY_MS) {
        const key = formatUtc8Date(t);
        ensureTrendBucket(key, key.slice(5, 10));
      }
    }
  }

  const modelStatsMap = new Map();

  for (const row of rawUsageRows) {
    if (!rowMatchesWindow(row)) continue;

    const calls = Number(row.calls) || 0;
    const inputTokens = Number(row.input_tokens) || 0;
    const cacheReadTokens = Number(row.cache_read_tokens) || 0;
    const outputTokens = Number(row.output_tokens) || 0;
    const thinkingTokens = Number(row.thinking_tokens) || 0;
    const totalTokens = Number(row.total_tokens) || 0;
    const costUsd = Number(row.cost_usd) || 0;
    const savedCostUsd = Number(row.saved_cost_usd) || 0;
    const unpricedCalls = Number(row.unpriced_calls) || 0;
    const { seriesKey, multiplier: quotaMultiplier } = resolveEffectiveMultiplier(
      row.pool_key,
      row.model_id,
    );
    const quotaCostUsd = costUsd * quotaMultiplier;

    // KPIs
    totals.calls += calls;
    totals.input_tokens += inputTokens;
    totals.cache_read_tokens += cacheReadTokens;
    totals.output_tokens += outputTokens;
    totals.thinking_tokens += thinkingTokens;
    totals.total_tokens += totalTokens;
    totals.cost_usd += costUsd;
    totals.quota_cost_usd += quotaCostUsd;
    totals.saved_cost_usd += savedCostUsd;
    totals.unpriced_calls += unpricedCalls;

    // Member aggregation
    let ms = memberStatsMap.get(row.member_id);
    if (!ms) {
      // Inactive member with historical rows: include safely if encountered
      const metaRow = allMemberById.get(row.member_id);
      const rawShares = Number(metaRow?.quota_shares);
      ms = {
        member_id: row.member_id,
        display_name: metaRow?.display_name || row.member_id,
        avatar_color: metaRow?.avatar_color || '#64748b',
        active: false,
        quota_shares: Number.isFinite(rawShares) && rawShares > 0 ? rawShares : 0,
        calls: 0,
        input_tokens: 0,
        cache_read_tokens: 0,
        output_tokens: 0,
        thinking_tokens: 0,
        total_tokens: 0,
        cost_usd: 0,
        saved_cost_usd: 0,
        by_pool: {
          gemini: { calls: 0, total_tokens: 0, cost_usd: 0, quota_cost_usd: 0 },
          claude_gpt: { calls: 0, total_tokens: 0, cost_usd: 0, quota_cost_usd: 0 },
          other: { calls: 0, total_tokens: 0, cost_usd: 0, quota_cost_usd: 0 },
        },
      };
      memberStatsMap.set(row.member_id, ms);
    }
    ms.calls += calls;
    ms.input_tokens += inputTokens;
    ms.cache_read_tokens += cacheReadTokens;
    ms.output_tokens += outputTokens;
    ms.thinking_tokens += thinkingTokens;
    ms.total_tokens += totalTokens;
    ms.cost_usd += costUsd;
    ms.saved_cost_usd += savedCostUsd;
    const poolBucket = ms.by_pool[row.pool_key] || ms.by_pool.other;
    poolBucket.calls += calls;
    poolBucket.total_tokens += totalTokens;
    poolBucket.cost_usd += costUsd;
    poolBucket.quota_cost_usd += quotaCostUsd;

    // Trend aggregation
    const bucketKey = granularity === 'hour' ? row.bucket_hour : row.report_date;
    const bucketLabel =
      granularity === 'hour'
        ? spansMultipleDays
          ? row.bucket_hour.slice(5)
          : row.bucket_hour.slice(11)
        : row.report_date.slice(5, 10);
    const tb = ensureTrendBucket(bucketKey, bucketLabel);
    tb.total_tokens += totalTokens;
    tb.cost_usd += costUsd;
    tb.calls += calls;
    if (!tb.by_member[row.member_id]) {
      tb.by_member[row.member_id] = { total_tokens: 0, cost_usd: 0, calls: 0 };
    }
    tb.by_member[row.member_id].total_tokens += totalTokens;
    tb.by_member[row.member_id].cost_usd += costUsd;
    tb.by_member[row.member_id].calls += calls;

    // Model aggregation
    let mod = modelStatsMap.get(row.model_id);
    if (!mod) {
      mod = {
        model_id: row.model_id,
        model_short: row.model_short,
        series_key: seriesKey,
        quota_multiplier: quotaMultiplier,
        pool_key: row.pool_key,
        calls: 0,
        input_tokens: 0,
        cache_read_tokens: 0,
        output_tokens: 0,
        thinking_tokens: 0,
        total_tokens: 0,
        cost_usd: 0,
        quota_cost_usd: 0,
        per_member: new Map(),
      };
      modelStatsMap.set(row.model_id, mod);
    }
    mod.calls += calls;
    mod.input_tokens += inputTokens;
    mod.cache_read_tokens += cacheReadTokens;
    mod.output_tokens += outputTokens;
    mod.thinking_tokens += thinkingTokens;
    mod.total_tokens += totalTokens;
    mod.cost_usd += costUsd;
    mod.quota_cost_usd += quotaCostUsd;
    let pm = mod.per_member.get(row.member_id);
    if (!pm) {
      pm = { cost_usd: 0, total_tokens: 0, calls: 0 };
      mod.per_member.set(row.member_id, pm);
    }
    pm.cost_usd += costUsd;
    pm.total_tokens += totalTokens;
    pm.calls += calls;
  }

  // Collapse active members' devices and index per-member last_seen_at, device_count & has_synced
  const allDeviceRows = devicesRes?.results || [];
  const syncedMemberIds = new Set(allDeviceRows.map((d) => d.member_id));
  const activeDeviceRows = allDeviceRows.filter((d) => Number(d.member_active) === 1);
  const collapsedDevices = collapseDevices(activeDeviceRows);
  const memberLastSeen = new Map();
  const memberDeviceCount = new Map();
  for (const dev of collapsedDevices) {
    memberDeviceCount.set(dev.member_id, (memberDeviceCount.get(dev.member_id) || 0) + 1);
    const prevSeen = memberLastSeen.get(dev.member_id) ?? 0;
    if (dev.last_seen_at > prevSeen) {
      memberLastSeen.set(dev.member_id, dev.last_seen_at);
    }
  }

  // Build members[]
  const totalUncached = totals.input_tokens + totals.output_tokens;
  const membersOutput = [...memberStatsMap.values()].map((ms) => {
    const memberUncached = ms.input_tokens + ms.output_tokens;
    const rawSnaps = memberQuotaByMember.get(ms.member_id) || [];
    rawSnaps.sort(
      (a, b) => QUOTA_POOL_KEYS.indexOf(a.pool_key) - QUOTA_POOL_KEYS.indexOf(b.pool_key),
    );
    const quotaSnapshots = rawSnaps.map((s) => ({
      pool_key: s.pool_key,
      pool_family: s.pool_family || POOL_FAMILY_MAP[s.pool_key],
      remaining_5h_pct: s.remaining_5h_pct ?? null,
      reset_5h_ms: s.reset_5h_ms ?? null,
      remaining_weekly_pct: s.remaining_weekly_pct ?? null,
      reset_weekly_ms: s.reset_weekly_ms ?? null,
      is_stale: isSnapshotStale(s, nowMs),
      observed_at_ms: s.observed_at_ms,
    }));

    return {
      member_id: ms.member_id,
      display_name: ms.display_name,
      avatar_color: ms.avatar_color,
      quota_shares: ms.quota_shares,
      share_pct:
        ms.active && totalActiveShares > 0
          ? roundTo((ms.quota_shares / totalActiveShares) * 100, 2)
          : 0,
      calls: ms.calls,
      input_tokens: ms.input_tokens,
      cache_read_tokens: ms.cache_read_tokens,
      output_tokens: ms.output_tokens,
      thinking_tokens: ms.thinking_tokens,
      total_tokens: ms.total_tokens,
      cost_usd: roundUsd(ms.cost_usd),
      saved_cost_usd: roundUsd(ms.saved_cost_usd),
      cache_hit_pct: calcCacheHitPct(ms.input_tokens, ms.cache_read_tokens),
      cost_share_pct: calcSharePct(ms.cost_usd, totals.cost_usd),
      token_share_pct: calcSharePct(ms.total_tokens, totals.total_tokens),
      uncached_share_pct: calcSharePct(memberUncached, totalUncached),
      by_pool: {
        gemini: {
          calls: ms.by_pool.gemini.calls,
          total_tokens: ms.by_pool.gemini.total_tokens,
          cost_usd: roundUsd(ms.by_pool.gemini.cost_usd),
        },
        claude_gpt: {
          calls: ms.by_pool.claude_gpt.calls,
          total_tokens: ms.by_pool.claude_gpt.total_tokens,
          cost_usd: roundUsd(ms.by_pool.claude_gpt.cost_usd),
        },
        other: {
          calls: ms.by_pool.other.calls,
          total_tokens: ms.by_pool.other.total_tokens,
          cost_usd: roundUsd(ms.by_pool.other.cost_usd),
        },
      },
      quota_snapshots: quotaSnapshots,
      last_seen_at: memberLastSeen.get(ms.member_id) ?? null,
      device_count: memberDeviceCount.get(ms.member_id) ?? 0,
    };
  });

  membersOutput.sort((a, b) => {
    if (b.cost_usd !== a.cost_usd) return b.cost_usd - a.cost_usd;
    if (b.total_tokens !== a.total_tokens) return b.total_tokens - a.total_tokens;
    return a.display_name.localeCompare(b.display_name);
  });

  // Build trend.buckets[]
  const trendBuckets = [...trendMap.values()]
    .sort((a, b) => a.key.localeCompare(b.key))
    .map((b) => {
      const byMemberRounded = {};
      for (const [mid, val] of Object.entries(b.by_member)) {
        byMemberRounded[mid] = {
          total_tokens: val.total_tokens,
          cost_usd: roundUsd(val.cost_usd),
          calls: val.calls,
        };
      }
      return {
        key: b.key,
        label: b.label,
        total_tokens: b.total_tokens,
        cost_usd: roundUsd(b.cost_usd),
        calls: b.calls,
        by_member: byMemberRounded,
      };
    });

  // Build models[]
  const modelsOutput = [...modelStatsMap.values()].map((mod) => {
    let topMemberId = null;
    let bestScore = null;
    for (const [mid, stats] of mod.per_member.entries()) {
      if (
        !bestScore ||
        stats.cost_usd > bestScore.cost_usd ||
        (stats.cost_usd === bestScore.cost_usd && stats.total_tokens > bestScore.total_tokens) ||
        (stats.cost_usd === bestScore.cost_usd &&
          stats.total_tokens === bestScore.total_tokens &&
          stats.calls > bestScore.calls)
      ) {
        bestScore = stats;
        topMemberId = mid;
      }
    }
    const topMemberName = topMemberId ? memberById.get(topMemberId)?.display_name || topMemberId : null;
    return {
      model_id: mod.model_id,
      model_short: mod.model_short,
      series_key: mod.series_key,
      quota_multiplier: mod.quota_multiplier,
      pool_key: mod.pool_key,
      calls: mod.calls,
      input_tokens: mod.input_tokens,
      cache_read_tokens: mod.cache_read_tokens,
      output_tokens: mod.output_tokens,
      thinking_tokens: mod.thinking_tokens,
      total_tokens: mod.total_tokens,
      cost_usd: roundUsd(mod.cost_usd),
      quota_cost_usd: roundUsd(mod.quota_cost_usd),
      cost_share_pct: calcSharePct(mod.cost_usd, totals.cost_usd),
      top_member_id: topMemberId,
      top_member_name: topMemberName,
    };
  });

  modelsOutput.sort((a, b) => {
    if (b.cost_usd !== a.cost_usd) return b.cost_usd - a.cost_usd;
    if (b.total_tokens !== a.total_tokens) return b.total_tokens - a.total_tokens;
    return b.calls - a.calls;
  });

  // Build cycles[]
  const cyclesList = (cyclesRes?.results || []).map((c) => ({
    cycle_id: c.cycle_id,
    pool_key: c.pool_key,
    cycle_number: c.cycle_number,
    cycle_start_ms: c.cycle_start_ms,
    cycle_end_ms: c.cycle_end_ms ?? null,
    open_reason: c.open_reason,
    note: c.note ?? null,
    is_active: c.cycle_end_ms == null,
  }));

  // Build quota_allocation (v1.1+ per-pool personal quota allocation engine with model multipliers)
  const allocationWindow = effectiveRange === '5h' ? '5h' : 'weekly';
  const allocationPoolKeys = effectivePool === 'all' ? QUOTA_POOL_KEYS : [effectivePool];
  const isPartialRange = effectiveRange !== 'cycle' && effectiveRange !== '5h';
  const allocationPools = allocationPoolKeys.map((poolKey) => {
    const cap = resolvePoolCapacity(poolKey, capacityByPool.get(poolKey));
    const eqFullUsd =
      allocationWindow === '5h' ? cap.effective_eq_full_5h_usd : cap.effective_eq_full_weekly_usd;
    const capacitySource = allocationWindow === '5h' ? cap.source_5h : cap.source_weekly;
    const autoSamples = allocationWindow === '5h' ? cap.auto_samples_5h : cap.auto_samples_weekly;
    const sharedRow = sharedQuotaByPool.get(poolKey) || null;
    const isExpired5h =
      allocationWindow === '5h' &&
      sharedRow?.reset_5h_ms != null &&
      Number(sharedRow.reset_5h_ms) <= nowMs;
    const rawOfficialRem =
      !isClosedSelectedCycle && !isPartialRange && !isExpired5h && sharedRow
        ? allocationWindow === '5h'
          ? sharedRow.remaining_5h_pct
          : sharedRow.remaining_weekly_pct
        : null;
    const officialRemainingPct =
      rawOfficialRem != null && Number.isFinite(Number(rawOfficialRem))
        ? roundTo(Number(rawOfficialRem), 2)
        : null;
    const officialUsedPct =
      officialRemainingPct != null
        ? roundTo(Math.max(0, Math.min(100, 100 - officialRemainingPct)), 2)
        : null;

    let poolTotalQuotaCostUsd = 0;
    let poolTotalRawApiCostUsd = 0;
    const poolMembers = [];
    for (const ms of memberStatsMap.values()) {
      const poolStats = ms.by_pool[poolKey] || {
        calls: 0,
        total_tokens: 0,
        cost_usd: 0,
        quota_cost_usd: 0,
      };
      const rawUsedApiCostUsd = Number(poolStats.cost_usd) || 0;
      const rawUsedQuotaCostUsd = Number(poolStats.quota_cost_usd) || 0;
      const rawCalls = Number(poolStats.calls) || 0;
      if (!ms.active && rawUsedApiCostUsd <= 0 && rawUsedQuotaCostUsd <= 0 && rawCalls <= 0) continue;

      poolTotalQuotaCostUsd += rawUsedQuotaCostUsd;
      poolTotalRawApiCostUsd += rawUsedApiCostUsd;
      const rawAllowancePoolPct =
        ms.active && totalActiveShares > 0 ? (ms.quota_shares / totalActiveShares) * 100 : 0;
      const rawAllowanceUsd = eqFullUsd * (rawAllowancePoolPct / 100);
      const rawUsedPoolPct = eqFullUsd > 0 ? (rawUsedQuotaCostUsd / eqFullUsd) * 100 : 0;
      const rawUsedOfAllowancePct =
        rawAllowancePoolPct > 0 ? (rawUsedPoolPct / rawAllowancePoolPct) * 100 : 0;
      const rawRemainingPoolPct = Math.max(0, rawAllowancePoolPct - rawUsedPoolPct);
      const rawRemainingUsd = Math.max(0, rawAllowanceUsd - rawUsedQuotaCostUsd);
      const rawOverQuotaPoolPct = Math.max(0, rawUsedPoolPct - rawAllowancePoolPct);

      let status = 'ok';
      if (rawUsedOfAllowancePct > 100) {
        status = 'over';
      } else if (rawUsedOfAllowancePct >= 80) {
        status = 'warning';
      }

      poolMembers.push({
        member_id: ms.member_id,
        display_name: ms.display_name,
        avatar_color: ms.avatar_color,
        active: Boolean(ms.active),
        quota_shares: ms.quota_shares,
        allowance_pool_pct: roundTo(rawAllowancePoolPct, 2),
        allowance_usd: roundUsd(rawAllowanceUsd),
        used_cost_usd: roundUsd(rawUsedQuotaCostUsd),
        used_quota_usd: roundUsd(rawUsedQuotaCostUsd),
        raw_api_cost_usd: roundUsd(rawUsedApiCostUsd),
        used_pool_pct: roundTo(rawUsedPoolPct, 2),
        used_of_allowance_pct: roundTo(rawUsedOfAllowancePct, 2),
        remaining_pool_pct: roundTo(rawRemainingPoolPct, 2),
        remaining_usd: roundUsd(rawRemainingUsd),
        over_quota_pool_pct: roundTo(rawOverQuotaPoolPct, 2),
        status,
        has_synced: syncedMemberIds.has(ms.member_id),
      });
    }

    poolMembers.sort((a, b) => {
      if (b.used_pool_pct !== a.used_pool_pct) return b.used_pool_pct - a.used_pool_pct;
      if (b.quota_shares !== a.quota_shares) return b.quota_shares - a.quota_shares;
      return a.display_name.localeCompare(b.display_name);
    });

    const attributedUsedPct = roundTo(
      eqFullUsd > 0 ? (poolTotalQuotaCostUsd / eqFullUsd) * 100 : 0,
      2,
    );
    const unattributedUsedPct =
      officialUsedPct != null ? Math.max(0, +(officialUsedPct - attributedUsedPct).toFixed(2)) : null;

    let poolModelWeights;
    if (
      isClosedSelectedCycle &&
      closedCycleWeightsMap !== null &&
      selectedCycle.pool_key === poolKey
    ) {
      const livePoolMap = currentWeightsByPool.get(poolKey);
      poolModelWeights = [...closedCycleWeightsMap.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([sk, mult]) => ({
          pool_key: poolKey,
          series_key: sk,
          model_label: livePoolMap?.get(sk)?.model_label || sk,
          effective_multiplier: mult,
          auto_multiplier: mult,
          override_multiplier: null,
          source: Math.abs(mult - 1) >= 0.01 ? 'calibrated' : 'default',
          auto_samples: 0,
          auto_device_count: 0,
          auto_observed_at_ms: 0,
        }));
    } else {
      poolModelWeights = [...(currentWeightsByPool.get(poolKey)?.values() || [])].sort((a, b) =>
        a.series_key.localeCompare(b.series_key),
      );
    }

    return {
      pool_key: poolKey,
      pool_family: sharedRow?.pool_family || POOL_FAMILY_MAP[poolKey],
      eq_full_usd: eqFullUsd,
      eq_full_5h_usd: cap.effective_eq_full_5h_usd,
      eq_full_weekly_usd: cap.effective_eq_full_weekly_usd,
      capacity_source: capacitySource,
      auto_samples: autoSamples,
      auto_observed_at_ms: cap.auto_observed_at_ms,
      is_partial_range: isPartialRange,
      official_used_pct: officialUsedPct,
      official_remaining_pct: officialRemainingPct,
      attributed_used_pct: attributedUsedPct,
      unattributed_used_pct: unattributedUsedPct,
      total_cost_usd: roundUsd(poolTotalQuotaCostUsd),
      total_quota_usd: roundUsd(poolTotalQuotaCostUsd),
      total_raw_api_cost_usd: roundUsd(poolTotalRawApiCostUsd),
      model_weights: poolModelWeights,
      members: poolMembers,
    };
  });

  const activeMembersCount = membersOutput.filter(
    (m) => memberById.has(m.member_id) && m.calls > 0,
  ).length;

  return jsonResponse({
    ok: true,
    meta: {
      range: effectiveRange,
      pool: effectivePool,
      pool_mode: poolModeParam,
      selected_cycle_id: selectedCycle ? selectedCycle.cycle_id : null,
      timezone: settings.timezone,
      tracking_start_ms: settings.tracking_start_ms,
      latest_collector_version: settings.latest_collector_version,
      release_download_url: settings.release_download_url,
      release_sha256: settings.release_sha256,
      server_time_ms: nowMs,
      role: auth?.role || 'viewer',
      admin_configured: Boolean(auth?.admin_configured),
      window: {
        effective_from_ms: effectiveFromMs,
        effective_to_ms: effectiveToMs,
        per_pool_windows: perPoolWindows,
      },
    },
    shared_pools: sharedPools,
    quota_allocation: {
      window: allocationWindow,
      range: effectiveRange,
      total_shares: roundTo(totalActiveShares, 4),
      pools: allocationPools,
    },
    active_cycles: {
      gemini: formatCycleRow(sharedActiveCycles.gemini),
      claude_gpt: formatCycleRow(sharedActiveCycles.claude_gpt),
    },
    cycles: cyclesList,
    kpis: {
      total_tokens: totals.total_tokens,
      input_tokens: totals.input_tokens,
      cache_read_tokens: totals.cache_read_tokens,
      output_tokens: totals.output_tokens,
      thinking_tokens: totals.thinking_tokens,
      cache_hit_pct: calcCacheHitPct(totals.input_tokens, totals.cache_read_tokens),
      cost_usd: roundUsd(totals.cost_usd),
      quota_cost_usd: roundUsd(totals.quota_cost_usd),
      saved_cost_usd: roundUsd(totals.saved_cost_usd),
      calls: totals.calls,
      unpriced_calls: totals.unpriced_calls,
      active_members: activeMembersCount,
      total_members: membersList.length,
      lowest_pool: buildLowestPool(sharedPools),
    },
    members: membersOutput,
    trend: {
      granularity,
      buckets: trendBuckets,
    },
    models: modelsOutput,
    devices: collapsedDevices,
  });
}
