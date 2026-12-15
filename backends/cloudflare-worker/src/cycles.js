import {
  COOLDOWN_MS,
  DEFAULT_TRACKING_START_MS,
  QUOTA_POOL_KEYS,
  errorResponse,
  jsonResponse,
  loadAppSettings,
  readJsonBody,
  resolveModelWeightRow,
} from './utils.js';

const SHARED_MEMBER_ID = '__shared__';
const DRIFT_TOLERANCE_MS = 3600000; // 1 hour
const MAX_FUTURE_RESET_MS = 300000; // 5 minutes
export const BONUS_RESET_CONFIRM_MS = 180000; // 3 minutes sustained elevation to confirm bonus reset
const SNAPBACK_MAX_TOLERANCE_PCT = 2; // <= prePct + min(2, jumpGain * 0.25) counts as snap-back
const PENDING_BONUS_RESET_MAX_AGE_MS = 86400000; // 24 hours (matches recent_points window)
const PENDING_BONUS_RESET_PREFIX = 'pending_bonus_reset:';
const CYCLE_UNDO_FLOOR_PREFIX = 'cycle_undo_floor:';

function isMissingSnapshotColErr(err) {
  return /no such column.*weights_snapshot_json/i.test(String(err?.message || err));
}

/**
 * Builds a frozen JSON map `{ [series_key]: effective_multiplier }` from the
 * current model_quota_weights rows for `poolKey`. Returns '{}' if empty or
 * table does not yet exist.
 */
export async function buildPoolWeightsSnapshotJson(db, poolKey) {
  const res = await db
    .prepare(
      `SELECT pool_key, series_key, model_label,
              auto_multiplier, auto_samples, auto_device_count, auto_observed_at_ms,
              override_multiplier
       FROM model_quota_weights
       WHERE pool_key = ?
       ORDER BY series_key ASC`,
    )
    .bind(poolKey)
    .all()
    .catch(() => ({ results: [] }));

  const snapshot = {};
  for (const row of res?.results || []) {
    if (!row?.series_key) continue;
    const resolved = resolveModelWeightRow(row);
    snapshot[resolved.series_key] = resolved.effective_multiplier;
  }
  return JSON.stringify(snapshot);
}

export function isBonusResetJump(prevRemPct, newRemPct) {
  if (typeof prevRemPct !== 'number' || typeof newRemPct !== 'number') return false;
  if (!Number.isFinite(prevRemPct) || !Number.isFinite(newRemPct)) return false;
  const prevUsed = 100 - prevRemPct;
  const newUsed = 100 - newRemPct;
  const rolloverDrop = prevUsed >= 5 && newUsed < 1;
  const weeklySuddenResetDrop =
    prevUsed >= 15 && newUsed <= prevUsed * 0.25 && prevUsed - newUsed >= 15;
  return rolloverDrop || weeklySuddenResetDrop;
}

export async function ensureActiveCycle(
  db,
  scopeType,
  memberId,
  poolKey,
  trackingStartMs = DEFAULT_TRACKING_START_MS,
) {
  let active = await db
    .prepare(
      `SELECT * FROM quota_cycles
       WHERE scope_type = ? AND member_id = ? AND pool_key = ? AND cycle_end_ms IS NULL`,
    )
    .bind(scopeType, memberId, poolKey)
    .first();

  if (active) return active;

  await db
    .prepare(
      `INSERT OR IGNORE INTO quota_cycles (
         scope_type, member_id, pool_key, cycle_number,
         cycle_start_ms, expected_reset_ms, cycle_end_ms,
         open_reason, note, created_at
       ) VALUES (?, ?, ?, 1, ?, NULL, NULL, 'activation', '20x 家庭组激活起算', ?)`,
    )
    .bind(scopeType, memberId, poolKey, trackingStartMs, trackingStartMs)
    .run();

  active = await db
    .prepare(
      `SELECT * FROM quota_cycles
       WHERE scope_type = ? AND member_id = ? AND pool_key = ? AND cycle_end_ms IS NULL`,
    )
    .bind(scopeType, memberId, poolKey)
    .first();

  return active;
}

function cycleStateKey(prefix, scopeType, memberId, poolKey) {
  return `${prefix}${scopeType}:${memberId}:${poolKey}`;
}

function parsePendingBonusReset(rawValue) {
  if (typeof rawValue !== 'string' || !rawValue) return null;
  try {
    const obj = JSON.parse(rawValue);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    if (
      !Number.isSafeInteger(obj.activeCycleId) ||
      !Number.isSafeInteger(obj.preTsMs) ||
      obj.preTsMs <= 0 ||
      !Number.isSafeInteger(obj.jumpTsMs) ||
      obj.jumpTsMs <= obj.preTsMs ||
      typeof obj.prePct !== 'number' ||
      !Number.isFinite(obj.prePct) ||
      obj.prePct < 0 ||
      obj.prePct > 100 ||
      typeof obj.jumpPct !== 'number' ||
      !Number.isFinite(obj.jumpPct) ||
      obj.jumpPct < 0 ||
      obj.jumpPct > 100
    ) {
      return null;
    }
    return {
      activeCycleId: obj.activeCycleId,
      preTsMs: obj.preTsMs,
      prePct: obj.prePct,
      jumpTsMs: obj.jumpTsMs,
      jumpPct: obj.jumpPct,
    };
  } catch {
    return null;
  }
}

async function loadCycleGuardState(db, scopeType, memberId, poolKey) {
  const pendingKey = cycleStateKey(PENDING_BONUS_RESET_PREFIX, scopeType, memberId, poolKey);
  const undoFloorKey = cycleStateKey(CYCLE_UNDO_FLOOR_PREFIX, scopeType, memberId, poolKey);
  try {
    const res = await db
      .prepare('SELECT key, value FROM app_settings WHERE key IN (?, ?)')
      .bind(pendingKey, undoFloorKey)
      .all();
    let pending = null;
    let hasPendingRow = false;
    let undoFloorMs = 0;
    for (const row of res?.results || []) {
      if (row.key === pendingKey) {
        hasPendingRow = true;
        pending = parsePendingBonusReset(row.value);
      } else if (row.key === undoFloorKey) {
        const parsed = Number(row.value);
        if (Number.isSafeInteger(parsed) && parsed > 0) {
          undoFloorMs = parsed;
        }
      }
    }
    return { pendingKey, undoFloorKey, pending, hasPendingRow, undoFloorMs };
  } catch {
    return { pendingKey, undoFloorKey, pending: null, hasPendingRow: false, undoFloorMs: 0 };
  }
}

async function savePendingBonusReset(db, pendingKey, pending, nowMs) {
  try {
    await db
      .prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .bind(pendingKey, JSON.stringify(pending), nowMs)
      .run();
  } catch {
    // Best-effort persistence if app_settings is unavailable
  }
}

async function clearPendingBonusReset(db, pendingKey) {
  try {
    await db.prepare('DELETE FROM app_settings WHERE key = ?').bind(pendingKey).run();
  } catch {
    // Best-effort cleanup
  }
}

function normalizeRecentPoints(points, maxTsMs = Infinity) {
  if (!Array.isArray(points) || points.length === 0) return [];
  const byTs = new Map();
  for (const pt of points) {
    if (!Array.isArray(pt) || pt.length < 3) continue;
    const ts = pt[0];
    const rem5h = pt[1];
    const remWeekly = pt[2];
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) continue;
    if (ts > maxTsMs) continue;
    if (
      typeof remWeekly !== 'number' ||
      !Number.isFinite(remWeekly) ||
      remWeekly < 0 ||
      remWeekly > 100
    ) {
      continue;
    }
    byTs.set(ts, [ts, rem5h, remWeekly]);
  }
  return Array.from(byTs.values()).sort((a, b) => a[0] - b[0]);
}

function buildObservationSeries(pts, prev, incoming, pending = null) {
  const byTs = new Map();

  // 1. Seed deferred tail-jump anchor if still valid for this active cycle
  if (pending) {
    byTs.set(pending.preTsMs, pending.prePct);
    byTs.set(pending.jumpTsMs, pending.jumpPct);
  }

  // 2. Seed prior persisted snapshot if strictly older than incoming
  if (
    prev &&
    typeof prev.observed_at_ms === 'number' &&
    Number.isFinite(prev.observed_at_ms) &&
    prev.observed_at_ms > 0 &&
    prev.observed_at_ms < incoming.observed_at_ms &&
    typeof prev.remaining_weekly_pct === 'number' &&
    Number.isFinite(prev.remaining_weekly_pct) &&
    prev.remaining_weekly_pct >= 0 &&
    prev.remaining_weekly_pct <= 100
  ) {
    byTs.set(prev.observed_at_ms, prev.remaining_weekly_pct);
  }

  // 3. Overlay local recent_points (granular history supersedes prev/pending on exact ts match)
  for (const pt of pts) {
    byTs.set(pt[0], pt[2]);
  }

  // 4. Authoritative latest observation always caps the series at incoming.observed_at_ms
  byTs.set(incoming.observed_at_ms, incoming.remaining_weekly_pct);

  return Array.from(byTs.entries()).sort((a, b) => a[0] - b[0]);
}

/**
 * Scans chronological `[tsMs, remWeeklyPct]` points for bonus early reset jumps
 * within `[minJumpTsMs, maxJumpTsMs]`. Rejects transient spikes that snap back
 * to `<= prePct + min(2, jumpGain * 0.25)` before staying elevated for `confirmMs`,
 * and defers unconfirmed tail jumps (`< confirmMs` elapsed) as `{ status: 'pending' }`.
 */
export function analyzeBonusResetSeries(
  series,
  { minJumpTsMs, maxJumpTsMs, confirmMs = BONUS_RESET_CONFIRM_MS },
) {
  if (!Array.isArray(series) || series.length < 2) {
    return { status: 'none' };
  }

  let latestPending = null;

  for (let i = 1; i < series.length; i += 1) {
    const [prevTs, prePct] = series[i - 1];
    const [jumpTs, jumpPct] = series[i];
    if (jumpTs < minJumpTsMs) continue;
    if (jumpTs > maxJumpTsMs) break;
    if (!isBonusResetJump(prePct, jumpPct)) continue;

    const jumpGain = jumpPct - prePct;
    const snapbackCeiling = prePct + Math.min(SNAPBACK_MAX_TOLERANCE_PCT, jumpGain * 0.25);

    let maxElevatedTs = jumpTs;
    let snappedBack = false;
    let confirmed = false;

    for (let k = i + 1; k < series.length; k += 1) {
      const [tsK, pctK] = series[k];
      if (pctK <= snapbackCeiling) {
        snappedBack = true;
        break;
      }
      maxElevatedTs = tsK;
      if (maxElevatedTs - jumpTs >= confirmMs) {
        confirmed = true;
        break;
      }
    }

    if (confirmed) {
      return {
        status: 'confirmed',
        cycleStartMs: jumpTs,
        prevRemainingPct: prePct,
        newRemainingPct: jumpPct,
        prevTsMs: prevTs,
        confirmedAtMs: maxElevatedTs,
      };
    }

    if (!snappedBack) {
      latestPending = {
        jumpTsMs: jumpTs,
        prevRemainingPct: prePct,
        newRemainingPct: jumpPct,
        prevTsMs: prevTs,
      };
    }
  }

  if (latestPending) {
    return { status: 'pending', ...latestPending };
  }
  return { status: 'none' };
}

/**
 * Evaluates automatic weekly quota reset (scheduled_reset & bonus_early_reset)
 * per protocol-v1.md Section 5.
 */
export async function evaluateAutoCycleTransition(
  db,
  {
    scopeType,
    memberId,
    poolKey,
    prev,
    incoming,
    triggeredByMember,
    trackingStartMs = DEFAULT_TRACKING_START_MS,
    nowMs = Date.now(),
  },
) {
  const activeCycle = await ensureActiveCycle(db, scopeType, memberId, poolKey, trackingStartMs);
  if (!activeCycle) return null;

  // Strictly gated on fresh incoming snapshots
  if (incoming.is_stale) return null;

  // First snapshot for this pool: populate expected_reset_ms if missing
  if (!prev) {
    if (incoming.reset_weekly_ms != null && activeCycle.expected_reset_ms == null) {
      await db
        .prepare('UPDATE quota_cycles SET expected_reset_ms = ? WHERE cycle_id = ?')
        .bind(incoming.reset_weekly_ms, activeCycle.cycle_id)
        .run();
    }
    return null;
  }

  // Must be monotonic and include weekly remaining percentage
  if (
    incoming.remaining_weekly_pct == null ||
    typeof incoming.observed_at_ms !== 'number' ||
    incoming.observed_at_ms <= prev.observed_at_ms
  ) {
    return null;
  }

  const syncExpectedResetIfMinorDrift = async () => {
    if (incoming.reset_weekly_ms == null) return;
    const shouldSync =
      activeCycle.expected_reset_ms == null ||
      (prev.reset_weekly_ms != null &&
        Math.abs(incoming.reset_weekly_ms - prev.reset_weekly_ms) <= DRIFT_TOLERANCE_MS) ||
      Math.abs(incoming.reset_weekly_ms - activeCycle.expected_reset_ms) <= DRIFT_TOLERANCE_MS;
    if (shouldSync && activeCycle.expected_reset_ms !== incoming.reset_weekly_ms) {
      await db
        .prepare('UPDATE quota_cycles SET expected_reset_ms = ? WHERE cycle_id = ?')
        .bind(incoming.reset_weekly_ms, activeCycle.cycle_id)
        .run();
    }
  };

  // Cooldown check: 30 minutes since active cycle start
  if (incoming.observed_at_ms - activeCycle.cycle_start_ms < COOLDOWN_MS) {
    await syncExpectedResetIfMinorDrift();
    return null;
  }

  let openReason = null;
  let newCycleStartMs = null;
  let prevRemainingPct = prev.remaining_weekly_pct;
  let newRemainingPct = incoming.remaining_weekly_pct;
  let note = null;

  const guardState = await loadCycleGuardState(db, scopeType, memberId, poolKey);
  const minJumpTsMs = Math.max(activeCycle.cycle_start_ms + COOLDOWN_MS, guardState.undoFloorMs + 1);
  const validPending =
    guardState.pending &&
    guardState.pending.activeCycleId === activeCycle.cycle_id &&
    guardState.pending.jumpTsMs >= minJumpTsMs &&
    guardState.pending.jumpTsMs <= incoming.observed_at_ms &&
    incoming.observed_at_ms - guardState.pending.jumpTsMs <= PENDING_BONUS_RESET_MAX_AGE_MS
      ? guardState.pending
      : null;

  let nextPendingToSave = null;
  let shouldClearPending = guardState.hasPendingRow && !validPending;

  // Rule 2: Scheduled Reset
  const prevResetMs = prev.reset_weekly_ms;
  const incomingResetMs = incoming.reset_weekly_ms;
  const passedScheduledReset =
    prevResetMs != null &&
    prevResetMs > activeCycle.cycle_start_ms &&
    incoming.observed_at_ms >= prevResetMs;
  const resetTimestampShiftedForward =
    prevResetMs != null &&
    incomingResetMs != null &&
    incomingResetMs > prevResetMs + DRIFT_TOLERANCE_MS;

  if (passedScheduledReset || resetTimestampShiftedForward) {
    openReason = 'scheduled_reset';
    if (
      prevResetMs != null &&
      prevResetMs <= incoming.observed_at_ms &&
      prevResetMs > activeCycle.cycle_start_ms
    ) {
      newCycleStartMs = prevResetMs;
    } else {
      newCycleStartMs = incoming.observed_at_ms;
    }
    note = '周额度定时重置';
    if (guardState.hasPendingRow) {
      shouldClearPending = true;
    }
  } else {
    // Rule 3: Bonus Early Reset (with transient spike & tail-spike confirmation guard)
    const hasRawRecentPoints = Array.isArray(incoming.recent_points) && incoming.recent_points.length > 0;
    const pts = normalizeRecentPoints(incoming.recent_points, incoming.observed_at_ms);

    if (!hasRawRecentPoints && !validPending) {
      // Backward compatibility for minimal/legacy callers that omit recent_points
      if (
        incoming.observed_at_ms >= minJumpTsMs &&
        isBonusResetJump(prev.remaining_weekly_pct, incoming.remaining_weekly_pct)
      ) {
        openReason = 'bonus_early_reset';
        newCycleStartMs = incoming.observed_at_ms;
        note = '检测到周额度提前重置 (Bonus Reset)';
      }
    } else {
      const series = buildObservationSeries(pts, prev, incoming, validPending);
      const analysis = analyzeBonusResetSeries(series, {
        minJumpTsMs,
        maxJumpTsMs: incoming.observed_at_ms,
      });

      if (analysis.status === 'confirmed') {
        openReason = 'bonus_early_reset';
        newCycleStartMs = analysis.cycleStartMs;
        prevRemainingPct = analysis.prevRemainingPct;
        newRemainingPct = analysis.newRemainingPct;
        note = '检测到周额度提前重置 (Bonus Reset)';
        if (guardState.hasPendingRow) {
          shouldClearPending = true;
        }
      } else if (analysis.status === 'pending') {
        const candidate = {
          activeCycleId: activeCycle.cycle_id,
          preTsMs: analysis.prevTsMs,
          prePct: analysis.prevRemainingPct,
          jumpTsMs: analysis.jumpTsMs,
          jumpPct: analysis.newRemainingPct,
        };
        const unchanged =
          validPending &&
          validPending.activeCycleId === candidate.activeCycleId &&
          validPending.preTsMs === candidate.preTsMs &&
          validPending.prePct === candidate.prePct &&
          validPending.jumpTsMs === candidate.jumpTsMs &&
          validPending.jumpPct === candidate.jumpPct;
        if (!unchanged) {
          nextPendingToSave = candidate;
          shouldClearPending = false;
        }
      } else if (guardState.hasPendingRow) {
        shouldClearPending = true;
      }
    }
  }

  if (!openReason) {
    if (nextPendingToSave) {
      await savePendingBonusReset(db, guardState.pendingKey, nextPendingToSave, nowMs);
    } else if (shouldClearPending) {
      await clearPendingBonusReset(db, guardState.pendingKey);
    }
    await syncExpectedResetIfMinorDrift();
    return null;
  }

  if (newCycleStartMs <= activeCycle.cycle_start_ms) {
    newCycleStartMs = Math.max(activeCycle.cycle_start_ms + 1, incoming.observed_at_ms);
  }

  const newCycleNumber = Number(activeCycle.cycle_number) + 1;
  const newExpectedResetMs =
    incoming.reset_weekly_ms != null && incoming.reset_weekly_ms > newCycleStartMs
      ? incoming.reset_weekly_ms
      : null;
  const weightsSnapshotJson = await buildPoolWeightsSnapshotJson(db, poolKey);

  const insertNewCycleStmt = () =>
    db
      .prepare(
        `INSERT INTO quota_cycles (
           scope_type, member_id, pool_key, cycle_number,
           cycle_start_ms, expected_reset_ms, cycle_end_ms,
           open_reason, prev_remaining_pct, new_remaining_pct,
           triggered_by_member, note, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        scopeType,
        memberId,
        poolKey,
        newCycleNumber,
        newCycleStartMs,
        newExpectedResetMs,
        openReason,
        prevRemainingPct ?? null,
        newRemainingPct ?? null,
        triggeredByMember || null,
        note,
        nowMs,
      );

  const pendingCleanupStmts = shouldClearPending
    ? [db.prepare('DELETE FROM app_settings WHERE key = ?').bind(guardState.pendingKey)]
    : [];

  try {
    await db.batch([
      db
        .prepare('UPDATE quota_cycles SET cycle_end_ms = ?, weights_snapshot_json = ? WHERE cycle_id = ?')
        .bind(newCycleStartMs, weightsSnapshotJson, activeCycle.cycle_id),
      insertNewCycleStmt(),
      ...pendingCleanupStmts,
    ]);
  } catch (err) {
    if (!isMissingSnapshotColErr(err)) throw err;
    await db.batch([
      db
        .prepare('UPDATE quota_cycles SET cycle_end_ms = ? WHERE cycle_id = ?')
        .bind(newCycleStartMs, activeCycle.cycle_id),
      insertNewCycleStmt(),
      ...pendingCleanupStmts,
    ]);
  }

  const opened = await db
    .prepare(
      `SELECT cycle_id, scope_type, member_id, pool_key, cycle_number, cycle_start_ms, open_reason
       FROM quota_cycles
       WHERE scope_type = ? AND member_id = ? AND pool_key = ? AND cycle_end_ms IS NULL`,
    )
    .bind(scopeType, memberId, poolKey)
    .first();

  return {
    cycle_id: opened.cycle_id,
    scope_type: opened.scope_type,
    member_id: opened.member_id,
    pool_key: opened.pool_key,
    cycle_number: opened.cycle_number,
    open_reason: opened.open_reason,
    cycle_start_ms: opened.cycle_start_ms,
  };
}

/**
 * POST /api/v1/cycles/reset (Admin-authenticated)
 */
export async function handleManualCycleReset(request, env, nowMs = Date.now()) {
  const parsed = await readJsonBody(request, 32 * 1024);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  const scope = body.scope;
  if (scope !== 'all_pools' && scope !== 'pool') {
    return errorResponse(400, 'INVALID_PAYLOAD', "scope must be 'all_pools' or 'pool'");
  }

  let targetPools;
  if (scope === 'all_pools') {
    targetPools = [...QUOTA_POOL_KEYS];
  } else {
    if (!QUOTA_POOL_KEYS.includes(body.pool_key)) {
      return errorResponse(400, 'INVALID_PAYLOAD', "pool_key must be 'gemini' or 'claude_gpt' when scope is 'pool'");
    }
    targetPools = [body.pool_key];
  }

  const poolMode = body.pool_mode ?? 'shared';
  if (poolMode !== 'shared' && poolMode !== 'per_member') {
    return errorResponse(400, 'INVALID_PAYLOAD', "pool_mode must be 'shared' or 'per_member'");
  }

  let scopeType = 'shared';
  let targetMemberId = SHARED_MEMBER_ID;
  if (poolMode === 'per_member') {
    scopeType = 'member';
    if (typeof body.member_id !== 'string' || !body.member_id.trim()) {
      return errorResponse(400, 'INVALID_PAYLOAD', "member_id is required when pool_mode is 'per_member'");
    }
    targetMemberId = body.member_id.trim();
    const memberRow = await env.DB.prepare('SELECT member_id FROM members WHERE member_id = ?')
      .bind(targetMemberId)
      .first();
    if (!memberRow) {
      return errorResponse(404, 'NOT_FOUND', `Member '${targetMemberId}' not found`);
    }
  }

  let resetAtMs = nowMs;
  if (body.reset_at_ms !== undefined && body.reset_at_ms !== null) {
    if (typeof body.reset_at_ms !== 'number' || !Number.isInteger(body.reset_at_ms) || body.reset_at_ms <= 0) {
      return errorResponse(400, 'INVALID_PAYLOAD', 'reset_at_ms must be a positive integer epoch timestamp');
    }
    resetAtMs = body.reset_at_ms;
  }

  if (resetAtMs > nowMs + MAX_FUTURE_RESET_MS) {
    return errorResponse(400, 'INVALID_PAYLOAD', 'reset_at_ms cannot be more than 5 minutes in the future');
  }

  let note = null;
  if (body.note !== undefined && body.note !== null) {
    if (typeof body.note !== 'string') {
      return errorResponse(400, 'INVALID_PAYLOAD', 'note must be a string or null');
    }
    note = body.note.trim().slice(0, 500) || null;
  }

  const settings = await loadAppSettings(env);
  const plans = [];

  for (const poolKey of targetPools) {
    const activeCycle = await ensureActiveCycle(
      env.DB,
      scopeType,
      targetMemberId,
      poolKey,
      settings.tracking_start_ms,
    );
    if (resetAtMs <= activeCycle.cycle_start_ms) {
      return errorResponse(
        400,
        'INVALID_PAYLOAD',
        `reset_at_ms (${resetAtMs}) must be strictly greater than current active cycle start (${activeCycle.cycle_start_ms}) for pool '${poolKey}'`,
      );
    }

    let quotaRow = null;
    if (scopeType === 'shared') {
      quotaRow = await env.DB.prepare(
        'SELECT remaining_weekly_pct, reset_weekly_ms FROM shared_quota_state WHERE pool_key = ?',
      )
        .bind(poolKey)
        .first();
    } else {
      quotaRow = await env.DB.prepare(
        'SELECT remaining_weekly_pct, reset_weekly_ms FROM member_quota_snapshots WHERE member_id = ? AND pool_key = ?',
      )
        .bind(targetMemberId, poolKey)
        .first();
    }

    const expectedResetMs =
      quotaRow?.reset_weekly_ms != null && quotaRow.reset_weekly_ms > resetAtMs
        ? quotaRow.reset_weekly_ms
        : null;
    const weightsSnapshotJson = await buildPoolWeightsSnapshotJson(env.DB, poolKey);

    plans.push({
      poolKey,
      activeCycle,
      prevRemainingPct: quotaRow?.remaining_weekly_pct ?? null,
      expectedResetMs,
      weightsSnapshotJson,
    });
  }

  const buildManualResetStmts = (includeSnapshot) => {
    const list = [];
    for (const plan of plans) {
      if (includeSnapshot) {
        list.push(
          env.DB
            .prepare('UPDATE quota_cycles SET cycle_end_ms = ?, weights_snapshot_json = ? WHERE cycle_id = ?')
            .bind(resetAtMs, plan.weightsSnapshotJson, plan.activeCycle.cycle_id),
        );
      } else {
        list.push(
          env.DB.prepare('UPDATE quota_cycles SET cycle_end_ms = ? WHERE cycle_id = ?').bind(
            resetAtMs,
            plan.activeCycle.cycle_id,
          ),
        );
      }
      list.push(
        env.DB.prepare(
          `INSERT INTO quota_cycles (
             scope_type, member_id, pool_key, cycle_number,
             cycle_start_ms, expected_reset_ms, cycle_end_ms,
             open_reason, prev_remaining_pct, new_remaining_pct,
             triggered_by_member, note, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, NULL, 'manual_reset', ?, NULL, 'admin', ?, ?)`,
        ).bind(
          scopeType,
          targetMemberId,
          plan.poolKey,
          Number(plan.activeCycle.cycle_number) + 1,
          resetAtMs,
          plan.expectedResetMs,
          plan.prevRemainingPct,
          note,
          nowMs,
        ),
      );
      list.push(
        env.DB.prepare('DELETE FROM app_settings WHERE key = ?').bind(
          cycleStateKey(PENDING_BONUS_RESET_PREFIX, scopeType, targetMemberId, plan.poolKey),
        ),
      );
    }
    return list;
  };

  try {
    await env.DB.batch(buildManualResetStmts(true));
  } catch (err) {
    if (!isMissingSnapshotColErr(err)) throw err;
    await env.DB.batch(buildManualResetStmts(false));
  }

  const cyclesOpened = [];
  for (const plan of plans) {
    const row = await env.DB.prepare(
      `SELECT cycle_id, scope_type, member_id, pool_key, cycle_number, cycle_start_ms, open_reason, note
       FROM quota_cycles
       WHERE scope_type = ? AND member_id = ? AND pool_key = ? AND cycle_end_ms IS NULL`,
    )
      .bind(scopeType, targetMemberId, plan.poolKey)
      .first();
    if (row) {
      cyclesOpened.push({
        cycle_id: row.cycle_id,
        scope_type: row.scope_type,
        member_id: row.member_id,
        pool_key: row.pool_key,
        cycle_number: row.cycle_number,
        cycle_start_ms: row.cycle_start_ms,
        open_reason: row.open_reason,
        note: row.note,
      });
    }
  }

  return jsonResponse({
    ok: true,
    cycles_opened: cyclesOpened,
  });
}

/**
 * POST /api/v1/cycles/undo (Admin-authenticated)
 */
export async function handleManualCycleUndo(request, env, nowMs = Date.now()) {
  const parsed = await readJsonBody(request, 16 * 1024);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  const poolKey = body.pool_key;
  if (!QUOTA_POOL_KEYS.includes(poolKey)) {
    return errorResponse(400, 'INVALID_PAYLOAD', "pool_key must be 'gemini' or 'claude_gpt'");
  }

  const poolMode = body.pool_mode ?? 'shared';
  if (poolMode !== 'shared' && poolMode !== 'per_member') {
    return errorResponse(400, 'INVALID_PAYLOAD', "pool_mode must be 'shared' or 'per_member'");
  }

  let scopeType = 'shared';
  let targetMemberId = SHARED_MEMBER_ID;
  if (poolMode === 'per_member') {
    scopeType = 'member';
    if (typeof body.member_id !== 'string' || !body.member_id.trim()) {
      return errorResponse(400, 'INVALID_PAYLOAD', "member_id is required when pool_mode is 'per_member'");
    }
    targetMemberId = body.member_id.trim();
  }

  const activeCycle = await env.DB.prepare(
    `SELECT cycle_id, cycle_number, cycle_start_ms, open_reason
     FROM quota_cycles
     WHERE scope_type = ? AND member_id = ? AND pool_key = ? AND cycle_end_ms IS NULL`,
  )
    .bind(scopeType, targetMemberId, poolKey)
    .first();

  if (!activeCycle) {
    return errorResponse(404, 'NOT_FOUND', `No active cycle found for pool '${poolKey}'`);
  }

  if (Number(activeCycle.cycle_number) <= 1 || activeCycle.open_reason === 'activation') {
    return errorResponse(409, 'CONFLICT', 'Cannot undo initial activation cycle (cycle #1)');
  }

  const prevCycle = await env.DB.prepare(
    `SELECT cycle_id
     FROM quota_cycles
     WHERE scope_type = ? AND member_id = ? AND pool_key = ? AND cycle_end_ms IS NOT NULL
     ORDER BY cycle_number DESC, cycle_id DESC
     LIMIT 1`,
  )
    .bind(scopeType, targetMemberId, poolKey)
    .first();

  if (!prevCycle) {
    return errorResponse(409, 'CONFLICT', 'No preceding cycle available to restore');
  }

  const guardState = await loadCycleGuardState(env.DB, scopeType, targetMemberId, poolKey);
  const cleanupStmts = [
    env.DB.prepare('DELETE FROM app_settings WHERE key = ?').bind(guardState.pendingKey),
  ];
  const undoFloorCandidate = Math.max(Number(activeCycle.cycle_start_ms) || 0, Number(nowMs) || 0);
  if (
    activeCycle.open_reason === 'bonus_early_reset' &&
    Number.isSafeInteger(undoFloorCandidate) &&
    undoFloorCandidate > guardState.undoFloorMs
  ) {
    cleanupStmts.push(
      env.DB
        .prepare(
          `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .bind(guardState.undoFloorKey, String(undoFloorCandidate), nowMs),
    );
  }

  // Delete active cycle first to preserve partial unique index idx_cycles_one_active
  try {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM quota_cycles WHERE cycle_id = ?').bind(activeCycle.cycle_id),
      env.DB
        .prepare('UPDATE quota_cycles SET cycle_end_ms = NULL, weights_snapshot_json = NULL WHERE cycle_id = ?')
        .bind(prevCycle.cycle_id),
      ...cleanupStmts,
    ]);
  } catch (err) {
    if (!isMissingSnapshotColErr(err)) throw err;
    await env.DB.batch([
      env.DB.prepare('DELETE FROM quota_cycles WHERE cycle_id = ?').bind(activeCycle.cycle_id),
      env.DB.prepare('UPDATE quota_cycles SET cycle_end_ms = NULL WHERE cycle_id = ?').bind(
        prevCycle.cycle_id,
      ),
      ...cleanupStmts,
    ]);
  }

  return jsonResponse({
    ok: true,
    reverted_cycle_id: activeCycle.cycle_id,
    restored_cycle_id: prevCycle.cycle_id,
    pool_key: poolKey,
  });
}
