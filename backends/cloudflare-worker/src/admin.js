import { bytesToBase64Url, sha256Hex } from './auth.js';
import {
  DAY_MS,
  DEFAULT_POOL_CAPACITIES,
  DEFAULT_QUOTA_SHARES,
  MAX_CAPACITY_USD,
  MAX_MODEL_MULTIPLIER,
  MAX_QUOTA_SHARES,
  MIN_CAPACITY_USD,
  MIN_MODEL_MULTIPLIER,
  MIN_QUOTA_SHARES,
  QUOTA_POOL_KEYS,
  SERIES_KEY_RE,
  errorResponse,
  formatUtc8Iso,
  isValidCapacityUsd,
  isValidModelMultiplier,
  isValidQuotaShares,
  jsonResponse,
  loadAppSettings,
  normalizeReleaseSha256,
  normalizeReleaseUrl,
  normalizeSemver,
  readJsonBody,
  resolveModelSeriesKey,
  resolveModelWeightRow,
  resolvePoolCapacity,
  roundTo,
} from './utils.js';

const MEMBER_ID_RE = /^[a-z0-9_-]{2,32}$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const DEFAULT_AVATAR_COLOR = '#3b82f6';
const DEFAULT_ENDPOINT = 'https://quota.example.com';
const GITHUB_REPO_URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\/|$)/i;

function generateMemberToken() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return `agy_mem_${bytesToBase64Url(bytes)}`;
}

function parseEmailList(rawEmail) {
  if (rawEmail === undefined || rawEmail === null) return [];
  const items = Array.isArray(rawEmail) ? rawEmail : String(rawEmail).split(',');
  return items
    .map((s) => String(s || '').trim().toLowerCase())
    .filter((s) => s.length > 0 && s.length <= 254);
}

function buildCollectorConfigJson(request, settings, { memberId, displayName, token, email }) {
  let endpoint = DEFAULT_ENDPOINT;
  try {
    const u = new URL(request.url);
    if (u.origin && u.origin !== 'null') {
      endpoint = u.origin;
    }
  } catch {
    // keep default endpoint
  }
  const emails = parseEmailList(email);
  let detectedRepo = null;
  if (typeof settings?.release_download_url === 'string') {
    const match = settings.release_download_url.trim().match(GITHUB_REPO_URL_RE);
    if (match) {
      const [owner, repo] = match[1].split('/');
      if (owner !== '.' && owner !== '..' && repo !== '.' && repo !== '..') {
        detectedRepo = match[1];
      }
    }
  }
  return {
    endpoint,
    token,
    timezone: settings.timezone,
    trackingStartAt: formatUtc8Iso(settings.tracking_start_ms),
    allowedAccounts: emails.length > 0 ? emails : ['REPLACE_WITH_FAMILY_EMAIL'],
    deviceLabel: `${displayName || memberId}-PC`,
    syncDays: 7,
    proxy: null,
    autoUpdate: true,
    autoUpdateRepo: detectedRepo,
  };
}

async function loadAdminMembers(db) {
  const [membersRes, deviceStatsRes] = await Promise.all([
    db
      .prepare(
        `SELECT member_id, display_name, avatar_color, quota_shares, active, created_at, updated_at
         FROM members
         ORDER BY created_at ASC, member_id ASC`,
      )
      .all(),
    db
      .prepare(
        `SELECT member_id, COUNT(*) AS device_count, MAX(last_seen_at) AS last_seen_at
         FROM devices
         GROUP BY member_id`,
      )
      .all(),
  ]);

  const deviceStatsByMember = new Map();
  for (const row of deviceStatsRes?.results || []) {
    deviceStatsByMember.set(row.member_id, {
      device_count: Number(row.device_count) || 0,
      last_seen_at: row.last_seen_at != null ? Number(row.last_seen_at) : null,
    });
  }

  const rawRows = membersRes?.results || [];
  const totalActiveShares = rawRows.reduce((sum, r) => {
    if (Number(r.active) !== 1) return sum;
    const shares = Number(r.quota_shares);
    return sum + (Number.isFinite(shares) && shares > 0 ? shares : DEFAULT_QUOTA_SHARES);
  }, 0);

  const members = rawRows.map((r) => {
    const isActive = Number(r.active) === 1;
    const rawShares = Number(r.quota_shares);
    const quotaShares = Number.isFinite(rawShares) && rawShares > 0 ? rawShares : DEFAULT_QUOTA_SHARES;
    const devStats = deviceStatsByMember.get(r.member_id) || { device_count: 0, last_seen_at: null };
    return {
      member_id: r.member_id,
      display_name: r.display_name,
      avatar_color: r.avatar_color,
      quota_shares: quotaShares,
      share_pct:
        isActive && totalActiveShares > 0 ? roundTo((quotaShares / totalActiveShares) * 100, 2) : 0,
      active: isActive,
      device_count: devStats.device_count,
      last_seen_at: devStats.last_seen_at,
      created_at: Number(r.created_at),
      updated_at: Number(r.updated_at),
    };
  });

  return {
    total_shares: roundTo(totalActiveShares, 4),
    members,
  };
}

async function loadAdminPoolCapacities(db) {
  const res = await db
    .prepare('SELECT * FROM pool_capacity_state')
    .all()
    .catch(() => ({ results: [] }));
  const byPool = new Map((res?.results || []).map((r) => [r.pool_key, r]));
  return QUOTA_POOL_KEYS.map((poolKey) => resolvePoolCapacity(poolKey, byPool.get(poolKey)));
}

async function loadAdminModelWeights(db, nowMs = Date.now()) {
  const cutoff30dMs = nowMs - 30 * DAY_MS;
  const [weightsRes, recentModelsRes] = await Promise.all([
    db
      .prepare(
        `SELECT pool_key, series_key, model_label,
                auto_multiplier, auto_samples, auto_device_count, auto_observed_at_ms,
                override_multiplier
         FROM model_quota_weights
         ORDER BY pool_key ASC, series_key ASC`,
      )
      .all()
      .catch(() => ({ results: [] })),
    db
      .prepare(
        `SELECT DISTINCT pool_key, model_id
         FROM device_hourly_models
         WHERE pool_key IN ('gemini', 'claude_gpt')
           AND bucket_start_ms >= ?`,
      )
      .bind(cutoff30dMs)
      .all()
      .catch(() => ({ results: [] })),
  ]);

  const merged = new Map();
  for (const row of weightsRes?.results || []) {
    if (!QUOTA_POOL_KEYS.includes(row.pool_key) || !row.series_key) continue;
    const resolved = resolveModelWeightRow(row);
    merged.set(`${resolved.pool_key}\u0000${resolved.series_key}`, resolved);
  }

  for (const row of recentModelsRes?.results || []) {
    if (!QUOTA_POOL_KEYS.includes(row.pool_key)) continue;
    const seriesKey = resolveModelSeriesKey(row.model_id);
    if (!seriesKey || !SERIES_KEY_RE.test(seriesKey)) continue;
    const compositeKey = `${row.pool_key}\u0000${seriesKey}`;
    if (!merged.has(compositeKey)) {
      merged.set(compositeKey, {
        pool_key: row.pool_key,
        series_key: seriesKey,
        model_label: seriesKey,
        effective_multiplier: 1,
        auto_multiplier: null,
        override_multiplier: null,
        source: 'default',
        auto_samples: 0,
        auto_device_count: 0,
        auto_observed_at_ms: 0,
      });
    }
  }

  return [...merged.values()].sort((a, b) => {
    if (a.pool_key !== b.pool_key) return a.pool_key.localeCompare(b.pool_key);
    return a.series_key.localeCompare(b.series_key);
  });
}

/**
 * GET /api/v1/admin/overview (Admin only)
 */
export async function handleAdminOverview(_request, env, nowMs = Date.now()) {
  const [memberData, poolCapacities, modelWeights, settings] = await Promise.all([
    loadAdminMembers(env.DB),
    loadAdminPoolCapacities(env.DB),
    loadAdminModelWeights(env.DB, nowMs),
    loadAppSettings(env),
  ]);

  return jsonResponse({
    ok: true,
    total_shares: memberData.total_shares,
    members: memberData.members,
    pool_capacities: poolCapacities,
    model_weights: modelWeights,
    settings: {
      tracking_start_ms: settings.tracking_start_ms,
      pool_mode: settings.pool_mode,
      timezone: settings.timezone,
      latest_collector_version: settings.latest_collector_version,
      release_download_url: settings.release_download_url,
      release_sha256: settings.release_sha256,
    },
  });
}

/**
 * PUT /api/v1/admin/members/shares (Admin only)
 * Body: { items: [{ member_id, quota_shares, display_name?, avatar_color? }] }
 */
export async function handleAdminUpdateShares(request, env, nowMs = Date.now()) {
  const parsed = await readJsonBody(request, 64 * 1024);
  if (!parsed.ok) return parsed.response;
  const items = parsed.data.items;

  if (!Array.isArray(items) || items.length === 0 || items.length > 100) {
    return errorResponse(400, 'INVALID_PAYLOAD', 'items must be a non-empty array (1-100 entries)');
  }

  const seenIds = new Set();
  const normalized = [];

  for (let i = 0; i < items.length; i += 1) {
    const it = items[i];
    if (!it || typeof it !== 'object' || Array.isArray(it)) {
      return errorResponse(400, 'INVALID_PAYLOAD', `items[${i}] must be an object`);
    }
    if (typeof it.member_id !== 'string' || !it.member_id.trim()) {
      return errorResponse(400, 'INVALID_PAYLOAD', `items[${i}].member_id is required`);
    }
    const memberId = it.member_id.trim();
    if (seenIds.has(memberId)) {
      return errorResponse(400, 'INVALID_PAYLOAD', `Duplicate member_id '${memberId}' in items`);
    }
    seenIds.add(memberId);

    if (!isValidQuotaShares(it.quota_shares)) {
      return errorResponse(
        400,
        'INVALID_PAYLOAD',
        `items[${i}].quota_shares must be a finite number between ${MIN_QUOTA_SHARES} and ${MAX_QUOTA_SHARES}`,
      );
    }

    let displayName = undefined;
    if (it.display_name !== undefined) {
      if (typeof it.display_name !== 'string' || !it.display_name.trim() || it.display_name.trim().length > 64) {
        return errorResponse(
          400,
          'INVALID_PAYLOAD',
          `items[${i}].display_name must be a non-empty string (<= 64 chars)`,
        );
      }
      displayName = it.display_name.trim();
    }

    let avatarColor = undefined;
    if (it.avatar_color !== undefined) {
      if (typeof it.avatar_color !== 'string' || !HEX_COLOR_RE.test(it.avatar_color.trim())) {
        return errorResponse(
          400,
          'INVALID_PAYLOAD',
          `items[${i}].avatar_color must be a 6-digit hex color like #3b82f6`,
        );
      }
      avatarColor = it.avatar_color.trim();
    }

    normalized.push({
      member_id: memberId,
      quota_shares: it.quota_shares,
      display_name: displayName,
      avatar_color: avatarColor,
    });
  }

  // Verify every referenced member exists
  const existingRes = await env.DB.prepare('SELECT member_id FROM members').all();
  const existingSet = new Set((existingRes?.results || []).map((r) => r.member_id));
  for (const item of normalized) {
    if (!existingSet.has(item.member_id)) {
      return errorResponse(404, 'NOT_FOUND', `Member '${item.member_id}' not found`);
    }
  }

  const stmts = normalized.map((item) => {
    const sets = ['quota_shares = ?'];
    const params = [item.quota_shares];
    if (item.display_name !== undefined) {
      sets.push('display_name = ?');
      params.push(item.display_name);
    }
    if (item.avatar_color !== undefined) {
      sets.push('avatar_color = ?');
      params.push(item.avatar_color);
    }
    sets.push('updated_at = ?');
    params.push(nowMs, item.member_id);
    return env.DB.prepare(`UPDATE members SET ${sets.join(', ')} WHERE member_id = ?`).bind(
      ...params,
    );
  });

  await env.DB.batch(stmts);
  const updated = await loadAdminMembers(env.DB);

  return jsonResponse({
    ok: true,
    total_shares: updated.total_shares,
    members: updated.members,
  });
}

/**
 * POST /api/v1/admin/members (Admin only)
 * Body: { member_id, display_name, avatar_color?, quota_shares?, email? }
 */
export async function handleAdminCreateMember(request, env, nowMs = Date.now()) {
  const parsed = await readJsonBody(request, 32 * 1024);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  const memberId = typeof body.member_id === 'string' ? body.member_id.trim() : '';
  if (!MEMBER_ID_RE.test(memberId)) {
    return errorResponse(
      400,
      'INVALID_PAYLOAD',
      'member_id must match ^[a-z0-9_-]{2,32}$',
    );
  }

  const displayName = typeof body.display_name === 'string' ? body.display_name.trim() : '';
  if (!displayName || displayName.length > 64) {
    return errorResponse(
      400,
      'INVALID_PAYLOAD',
      'display_name must be a non-empty string (<= 64 chars)',
    );
  }

  const avatarColor =
    body.avatar_color !== undefined && body.avatar_color !== null
      ? String(body.avatar_color).trim()
      : DEFAULT_AVATAR_COLOR;
  if (!HEX_COLOR_RE.test(avatarColor)) {
    return errorResponse(
      400,
      'INVALID_PAYLOAD',
      'avatar_color must be a 6-digit hex color like #3b82f6',
    );
  }

  const quotaShares =
    body.quota_shares !== undefined && body.quota_shares !== null
      ? body.quota_shares
      : DEFAULT_QUOTA_SHARES;
  if (!isValidQuotaShares(quotaShares)) {
    return errorResponse(
      400,
      'INVALID_PAYLOAD',
      `quota_shares must be a finite number between ${MIN_QUOTA_SHARES} and ${MAX_QUOTA_SHARES}`,
    );
  }

  const existing = await env.DB.prepare('SELECT member_id FROM members WHERE member_id = ?')
    .bind(memberId)
    .first();
  if (existing) {
    return errorResponse(409, 'CONFLICT', `Member '${memberId}' already exists`);
  }

  const token = generateMemberToken();
  const tokenHash = await sha256Hex(token);

  await env.DB.prepare(
    `INSERT INTO members (
       member_id, display_name, avatar_color, quota_shares,
       ingest_token_hash, active, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
  )
    .bind(memberId, displayName, avatarColor, quotaShares, tokenHash, nowMs, nowMs)
    .run();

  const [memberData, settings] = await Promise.all([
    loadAdminMembers(env.DB),
    loadAppSettings(env),
  ]);
  const createdMember = memberData.members.find((m) => m.member_id === memberId);
  const configJson = buildCollectorConfigJson(request, settings, {
    memberId,
    displayName,
    token,
    email: body.email,
  });

  return jsonResponse(
    {
      ok: true,
      member: createdMember,
      token,
      config_json: configJson,
    },
    201,
  );
}

/**
 * PATCH /api/v1/admin/members/:id (Admin only)
 * Body: { display_name?, avatar_color?, quota_shares?, active? }
 */
export async function handleAdminPatchMember(request, env, memberId, nowMs = Date.now()) {
  const existing = await env.DB.prepare('SELECT member_id FROM members WHERE member_id = ?')
    .bind(memberId)
    .first();
  if (!existing) {
    return errorResponse(404, 'NOT_FOUND', `Member '${memberId}' not found`);
  }

  const parsed = await readJsonBody(request, 32 * 1024);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  const sets = [];
  const params = [];

  if (body.display_name !== undefined) {
    if (typeof body.display_name !== 'string' || !body.display_name.trim() || body.display_name.trim().length > 64) {
      return errorResponse(400, 'INVALID_PAYLOAD', 'display_name must be a non-empty string (<= 64 chars)');
    }
    sets.push('display_name = ?');
    params.push(body.display_name.trim());
  }

  if (body.avatar_color !== undefined) {
    if (typeof body.avatar_color !== 'string' || !HEX_COLOR_RE.test(body.avatar_color.trim())) {
      return errorResponse(400, 'INVALID_PAYLOAD', 'avatar_color must be a 6-digit hex color like #3b82f6');
    }
    sets.push('avatar_color = ?');
    params.push(body.avatar_color.trim());
  }

  if (body.quota_shares !== undefined) {
    if (!isValidQuotaShares(body.quota_shares)) {
      return errorResponse(
        400,
        'INVALID_PAYLOAD',
        `quota_shares must be a finite number between ${MIN_QUOTA_SHARES} and ${MAX_QUOTA_SHARES}`,
      );
    }
    sets.push('quota_shares = ?');
    params.push(body.quota_shares);
  }

  if (body.active !== undefined) {
    let activeInt;
    if (body.active === 1 || body.active === true) {
      activeInt = 1;
    } else if (body.active === 0 || body.active === false) {
      activeInt = 0;
    } else {
      return errorResponse(400, 'INVALID_PAYLOAD', 'active must be 0, 1, false, or true');
    }
    sets.push('active = ?');
    params.push(activeInt);
  }

  if (sets.length === 0) {
    return errorResponse(
      400,
      'INVALID_PAYLOAD',
      'At least one of display_name, avatar_color, quota_shares, or active must be provided',
    );
  }

  sets.push('updated_at = ?');
  params.push(nowMs, memberId);

  await env.DB.prepare(`UPDATE members SET ${sets.join(', ')} WHERE member_id = ?`)
    .bind(...params)
    .run();

  const updated = await loadAdminMembers(env.DB);
  const member = updated.members.find((m) => m.member_id === memberId);

  return jsonResponse({
    ok: true,
    member,
    total_shares: updated.total_shares,
    members: updated.members,
  });
}

/**
 * POST /api/v1/admin/members/:id/rotate-token (Admin only)
 * Optional body: { email? }
 */
export async function handleAdminRotateToken(request, env, memberId, nowMs = Date.now()) {
  const existing = await env.DB.prepare(
    'SELECT member_id, display_name FROM members WHERE member_id = ?',
  )
    .bind(memberId)
    .first();
  if (!existing) {
    return errorResponse(404, 'NOT_FOUND', `Member '${memberId}' not found`);
  }

  let email = null;
  const rawText = await request.text().catch(() => '');
  if (rawText && rawText.trim().length > 0) {
    let body;
    try {
      body = JSON.parse(rawText);
    } catch {
      return errorResponse(400, 'INVALID_PAYLOAD', 'Malformed JSON payload');
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return errorResponse(400, 'INVALID_PAYLOAD', 'Request body must be a JSON object');
    }
    email = body.email ?? null;
  }

  const token = generateMemberToken();
  const tokenHash = await sha256Hex(token);

  await env.DB.prepare(
    'UPDATE members SET ingest_token_hash = ?, updated_at = ? WHERE member_id = ?',
  )
    .bind(tokenHash, nowMs, memberId)
    .run();

  const settings = await loadAppSettings(env);
  const configJson = buildCollectorConfigJson(request, settings, {
    memberId: existing.member_id,
    displayName: existing.display_name,
    token,
    email,
  });

  return jsonResponse({
    ok: true,
    member_id: existing.member_id,
    token,
    config_json: configJson,
  });
}

/**
 * PUT /api/v1/admin/pool-capacities (Admin only)
 * Body: { pool_key: "gemini"|"claude_gpt", override_eq_full_5h_usd?: number|null, override_eq_full_weekly_usd?: number|null }
 */
export async function handleAdminUpdatePoolCapacities(request, env, nowMs = Date.now()) {
  const parsed = await readJsonBody(request, 32 * 1024);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  if (!QUOTA_POOL_KEYS.includes(body.pool_key)) {
    return errorResponse(400, 'INVALID_PAYLOAD', "pool_key must be 'gemini' or 'claude_gpt'");
  }

  const has5h = Object.prototype.hasOwnProperty.call(body, 'override_eq_full_5h_usd');
  const hasWeekly = Object.prototype.hasOwnProperty.call(body, 'override_eq_full_weekly_usd');
  if (!has5h && !hasWeekly) {
    return errorResponse(
      400,
      'INVALID_PAYLOAD',
      'At least one of override_eq_full_5h_usd or override_eq_full_weekly_usd must be provided',
    );
  }

  if (has5h && body.override_eq_full_5h_usd !== null && !isValidCapacityUsd(body.override_eq_full_5h_usd)) {
    return errorResponse(
      400,
      'INVALID_PAYLOAD',
      `override_eq_full_5h_usd must be null or a finite number in [${MIN_CAPACITY_USD}, ${MAX_CAPACITY_USD}]`,
    );
  }

  if (
    hasWeekly &&
    body.override_eq_full_weekly_usd !== null &&
    !isValidCapacityUsd(body.override_eq_full_weekly_usd)
  ) {
    return errorResponse(
      400,
      'INVALID_PAYLOAD',
      `override_eq_full_weekly_usd must be null or a finite number in [${MIN_CAPACITY_USD}, ${MAX_CAPACITY_USD}]`,
    );
  }

  const existing = await env.DB.prepare('SELECT * FROM pool_capacity_state WHERE pool_key = ?')
    .bind(body.pool_key)
    .first();

  const defaults = DEFAULT_POOL_CAPACITIES[body.pool_key];
  const nextOverride5h = has5h
    ? body.override_eq_full_5h_usd
    : (existing?.override_eq_full_5h_usd ?? null);
  const nextOverrideWeekly = hasWeekly
    ? body.override_eq_full_weekly_usd
    : (existing?.override_eq_full_weekly_usd ?? null);

  await env.DB.prepare(
    `INSERT INTO pool_capacity_state (
       pool_key, default_eq_full_5h_usd, default_eq_full_weekly_usd,
       override_eq_full_5h_usd, override_eq_full_weekly_usd, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(pool_key) DO UPDATE SET
       override_eq_full_5h_usd = excluded.override_eq_full_5h_usd,
       override_eq_full_weekly_usd = excluded.override_eq_full_weekly_usd,
       updated_at = excluded.updated_at`,
  )
    .bind(
      body.pool_key,
      defaults.eq_full_5h_usd,
      defaults.eq_full_weekly_usd,
      nextOverride5h,
      nextOverrideWeekly,
      nowMs,
    )
    .run();

  const poolCapacities = await loadAdminPoolCapacities(env.DB);
  const updatedPool = poolCapacities.find((p) => p.pool_key === body.pool_key);

  return jsonResponse({
    ok: true,
    pool_capacity: updatedPool,
    pool_capacities: poolCapacities,
  });
}

/**
 * PUT /api/v1/admin/model-weights (Admin only)
 * Body: { items: [{ pool_key, series_key, model_label?, override_multiplier: number | null }] }
 */
export async function handleAdminUpdateModelWeights(request, env, nowMs = Date.now()) {
  const parsed = await readJsonBody(request, 64 * 1024);
  if (!parsed.ok) return parsed.response;
  const items = parsed.data.items;

  if (!Array.isArray(items) || items.length === 0 || items.length > 100) {
    return errorResponse(400, 'INVALID_PAYLOAD', 'items must be a non-empty array (1-100 entries)');
  }

  const seenKeys = new Set();
  const normalized = [];

  for (let i = 0; i < items.length; i += 1) {
    const it = items[i];
    if (!it || typeof it !== 'object' || Array.isArray(it)) {
      return errorResponse(400, 'INVALID_PAYLOAD', `items[${i}] must be an object`);
    }
    if (!QUOTA_POOL_KEYS.includes(it.pool_key)) {
      return errorResponse(
        400,
        'INVALID_PAYLOAD',
        `items[${i}].pool_key must be 'gemini' or 'claude_gpt'`,
      );
    }
    if (typeof it.series_key !== 'string' || !it.series_key.trim()) {
      return errorResponse(400, 'INVALID_PAYLOAD', `items[${i}].series_key must be a non-empty string`);
    }
    const seriesKey = resolveModelSeriesKey(it.series_key);
    if (!seriesKey || !SERIES_KEY_RE.test(seriesKey)) {
      return errorResponse(
        400,
        'INVALID_PAYLOAD',
        `items[${i}].series_key is not a valid model series key`,
      );
    }

    const compositeKey = `${it.pool_key}\u0000${seriesKey}`;
    if (seenKeys.has(compositeKey)) {
      return errorResponse(
        400,
        'INVALID_PAYLOAD',
        `Duplicate model weight entry '${it.pool_key}/${seriesKey}' in items`,
      );
    }
    seenKeys.add(compositeKey);

    let modelLabel = '';
    if (it.model_label !== undefined && it.model_label !== null) {
      if (typeof it.model_label !== 'string' || it.model_label.trim().length > 64) {
        return errorResponse(
          400,
          'INVALID_PAYLOAD',
          `items[${i}].model_label must be a string (<= 64 chars) or null`,
        );
      }
      modelLabel = it.model_label.trim();
    }

    if (!Object.prototype.hasOwnProperty.call(it, 'override_multiplier')) {
      return errorResponse(
        400,
        'INVALID_PAYLOAD',
        `items[${i}].override_multiplier must be provided (number in [${MIN_MODEL_MULTIPLIER}, ${MAX_MODEL_MULTIPLIER}] or null)`,
      );
    }

    let overrideMultiplier = null;
    if (it.override_multiplier !== null) {
      if (!isValidModelMultiplier(it.override_multiplier)) {
        return errorResponse(
          400,
          'INVALID_PAYLOAD',
          `items[${i}].override_multiplier must be null or a finite number in [${MIN_MODEL_MULTIPLIER}, ${MAX_MODEL_MULTIPLIER}]`,
        );
      }
      overrideMultiplier = roundTo(it.override_multiplier, 2);
    }

    normalized.push({
      pool_key: it.pool_key,
      series_key: seriesKey,
      model_label: modelLabel,
      override_multiplier: overrideMultiplier,
    });
  }

  const stmts = normalized.map((item) =>
    env.DB
      .prepare(
        `INSERT INTO model_quota_weights (
           pool_key, series_key, model_label,
           auto_multiplier, auto_samples, auto_device_count, auto_observed_at_ms,
           override_multiplier, updated_at
         ) VALUES (?, ?, ?, NULL, 0, 0, 0, ?, ?)
         ON CONFLICT(pool_key, series_key) DO UPDATE SET
           model_label = COALESCE(NULLIF(?, ''), model_quota_weights.model_label),
           override_multiplier = excluded.override_multiplier,
           updated_at = excluded.updated_at`,
      )
      .bind(
        item.pool_key,
        item.series_key,
        item.model_label || item.series_key,
        item.override_multiplier,
        nowMs,
        item.model_label,
      ),
  );

  await env.DB.batch(stmts);
  const modelWeights = await loadAdminModelWeights(env.DB, nowMs);

  return jsonResponse({
    ok: true,
    model_weights: modelWeights,
  });
}

/**
 * PUT /api/v1/admin/settings (Admin only)
 * Body: { tracking_start_ms?, pool_mode?, latest_collector_version?, release_download_url?, release_sha256? }
 */
export async function handleAdminUpdateSettings(request, env, nowMs = Date.now()) {
  const parsed = await readJsonBody(request, 16 * 1024);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  const stmts = [];

  if (body.tracking_start_ms !== undefined) {
    if (
      typeof body.tracking_start_ms !== 'number' ||
      !Number.isSafeInteger(body.tracking_start_ms) ||
      body.tracking_start_ms <= 0
    ) {
      return errorResponse(
        400,
        'INVALID_PAYLOAD',
        'tracking_start_ms must be a positive integer epoch timestamp in ms',
      );
    }
    const closedCycle1Conflict = await env.DB.prepare(
      `SELECT cycle_id, pool_key, cycle_end_ms
       FROM quota_cycles
       WHERE open_reason = 'activation' AND cycle_number = 1
         AND cycle_end_ms IS NOT NULL AND cycle_end_ms <= ?
       LIMIT 1`,
    )
      .bind(body.tracking_start_ms)
      .first();
    if (closedCycle1Conflict) {
      return errorResponse(
        409,
        'CONFLICT',
        `tracking_start_ms (${body.tracking_start_ms}) must be earlier than closed Cycle #1 end (${closedCycle1Conflict.cycle_end_ms})`,
      );
    }
    stmts.push(
      env.DB.prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ('tracking_start_ms', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).bind(String(body.tracking_start_ms), nowMs),
      env.DB.prepare(
        `UPDATE quota_cycles
         SET cycle_start_ms = ?
         WHERE open_reason = 'activation' AND cycle_number = 1
           AND (cycle_end_ms IS NULL OR cycle_end_ms > ?)`,
      ).bind(body.tracking_start_ms, body.tracking_start_ms),
    );
  }

  if (body.pool_mode !== undefined) {
    if (body.pool_mode !== 'shared' && body.pool_mode !== 'per_member') {
      return errorResponse(400, 'INVALID_PAYLOAD', "pool_mode must be 'shared' or 'per_member'");
    }
    stmts.push(
      env.DB.prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ('pool_mode', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).bind(body.pool_mode, nowMs),
    );
  }

  if (body.latest_collector_version !== undefined) {
    const normalizedVer = normalizeSemver(body.latest_collector_version);
    if (!normalizedVer) {
      return errorResponse(
        400,
        'INVALID_PAYLOAD',
        'latest_collector_version must be a valid SemVer string like 1.4.1',
      );
    }
    stmts.push(
      env.DB.prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ('latest_collector_version', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).bind(normalizedVer, nowMs),
    );
  }

  if (body.release_download_url !== undefined) {
    const normalizedUrl = normalizeReleaseUrl(body.release_download_url);
    if (normalizedUrl === null) {
      return errorResponse(
        400,
        'INVALID_PAYLOAD',
        'release_download_url must be empty or a valid https:// URL (<= 512 chars)',
      );
    }
    stmts.push(
      env.DB.prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ('release_download_url', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).bind(normalizedUrl, nowMs),
    );
  }

  if (body.release_sha256 !== undefined) {
    const parsedSha = normalizeReleaseSha256(body.release_sha256);
    if (!parsedSha.ok) {
      return errorResponse(
        400,
        'INVALID_PAYLOAD',
        'release_sha256 must be null, empty, or a 64-character hex SHA-256 string (optional sha256: prefix)',
      );
    }
    if (parsedSha.value !== null) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO app_settings (key, value, updated_at) VALUES ('release_sha256', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).bind(parsedSha.value, nowMs),
      );
    } else {
      stmts.push(env.DB.prepare(`DELETE FROM app_settings WHERE key = 'release_sha256'`));
    }
  }

  if (stmts.length === 0) {
    return errorResponse(
      400,
      'INVALID_PAYLOAD',
      'At least one of tracking_start_ms, pool_mode, latest_collector_version, release_download_url, or release_sha256 must be provided',
    );
  }

  await env.DB.batch(stmts);
  const settings = await loadAppSettings(env);

  return jsonResponse({
    ok: true,
    settings: {
      tracking_start_ms: settings.tracking_start_ms,
      pool_mode: settings.pool_mode,
      timezone: settings.timezone,
      latest_collector_version: settings.latest_collector_version,
      release_download_url: settings.release_download_url,
      release_sha256: settings.release_sha256,
    },
  });
}
