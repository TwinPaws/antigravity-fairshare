/**
 * Antigravity Family Quota Monitor — Single-Page Dashboard (v2)
 * Pure Vanilla ESM · Zero External CDN Dependencies · Protocol v1
 *
 * Security: every dynamic value interpolated into HTML goes through escapeHtml()
 * (or is a locally computed finite number). Member colors are validated as hex.
 */

const QUOTA_STALE_MS = 21_600_000; // 6 hours
const UTC8_OFFSET_MS = 8 * 3_600_000;
const AUTO_REFRESH_MS = 60_000;
const THEME_STORAGE_KEY = 'agy_family_theme';
const UNDO_ARM_MS = 4_000;

const OPEN_REASON_LABELS = {
  activation: '20x 激活起算',
  scheduled_reset: '周自动重置',
  bonus_early_reset: '🎉 福利提前重置',
  manual_reset: '手动新开周期',
};

const OPEN_REASON_SHORT = {
  activation: '激活',
  scheduled_reset: '周重置',
  bonus_early_reset: '福利重置',
  manual_reset: '手动',
};

const POOL_LABELS = {
  gemini: 'Gemini',
  claude_gpt: 'Claude & GPT',
  other: '其他',
};

const POOL_MARKS = { gemini: 'G', claude_gpt: 'C', other: '·' };
const POOL_ORDER = { gemini: 0, claude_gpt: 1, other: 2 };

const OS_LABELS = {
  win32: 'Windows',
  darwin: 'macOS',
  linux: 'Linux',
};

const SYNC_STATUS_META = {
  ok: { label: '同步正常', cls: 'badge-green' },
  stale_quota: { label: '额度快照陈旧', cls: 'badge-amber' },
  schema_warn: { label: '账本版本告警', cls: 'badge-red' },
  cli_fallback: { label: 'CLI 回退模式', cls: 'badge-neutral' },
};

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const FALLBACK_COLORS = ['#2563eb', '#7c3aed', '#0d9488', '#ea580c', '#db2777', '#4f46e5'];
const HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;

const ICON_CLOCK = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 14"/></svg>';

const CAPACITY_SOURCE_LABELS = {
  manual_override: '手动覆写',
  calibrated: '已校准',
  default_baseline: '默认基准',
};

const WEIGHT_SOURCE_META = {
  manual_override: { label: '手动锁定', cls: 'cap-manual_override' },
  calibrated: { label: '自动', cls: 'cap-calibrated' },
  default: { label: '默认', cls: 'cap-default_baseline' },
};

const WEIGHT_MIN = 0.1;
const WEIGHT_MAX = 20;

const ALLOC_STATUS_TONE = { ok: 'green', warning: 'amber', over: 'red' };
const SHARE_PRESETS = [5, 10, 20];
const SHARES_MIN = 0.5;
const SHARES_MAX = 1000;
const MEMBER_ID_RE = /^[a-z0-9_-]{2,32}$/;
const HEX6_RE = /^#[0-9a-fA-F]{6}$/;

const state = {
  authenticated: false,
  loading: false,
  range: 'cycle',
  pool: 'all',
  poolMode: 'shared',
  poolModeInitialized: false,
  cycleId: null,
  modelsSort: { key: 'cost_usd', dir: 'desc' },
  compactNamesSafe: true,
  role: null, // 'viewer' | 'admin' | null
  adminConfigured: false,
  clockOffsetMs: 0,
  lastFetchedAtMs: null,
  summary: null,
  countdownTimer: null,
  autoRefreshTimer: null,
  allocDetails: new Map(), // `${poolKey}::${id}` -> { html, color, pctText, labelText }
  modalStack: [], // [{ id, returnFocus }]
  undoArmTimer: null,
  admin: {
    overview: null,
    tab: 'shares',
    draftShares: new Map(), // member_id -> number
    loading: false,
    rotateArm: null, // { memberId, timer }
  },
};

const $ = (id) => document.getElementById(id);

/* ============================================================================
 * Utilities & Formatting (Asia/Shanghai UTC+8)
 * ============================================================================ */

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getServerNowMs() {
  return Date.now() + state.clockOffsetMs;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function isPositiveMs(ms) {
  return Number.isFinite(ms) && ms > 0;
}

function getUtc8Parts(ms) {
  const d = new Date(ms + UTC8_OFFSET_MS);
  return {
    y: d.getUTCFullYear(),
    m: pad2(d.getUTCMonth() + 1),
    d: pad2(d.getUTCDate()),
    H: pad2(d.getUTCHours()),
    M: pad2(d.getUTCMinutes()),
    S: pad2(d.getUTCSeconds()),
    wd: d.getUTCDay(),
  };
}

function formatUtc8DateTime(ms, includeYear = false) {
  if (!isPositiveMs(ms)) return '—';
  const p = getUtc8Parts(ms);
  return includeYear
    ? `${p.y}-${p.m}-${p.d} ${p.H}:${p.M}`
    : `${p.m}-${p.d} ${p.H}:${p.M}`;
}

function formatUtc8Time(ms) {
  if (!isPositiveMs(ms)) return '—';
  const p = getUtc8Parts(ms);
  return `${p.H}:${p.M}:${p.S}`;
}

/** Absolute reset moment: "今天 18:00" / "明天 03:00" / "12-15 周一 08:00" */
function formatResetMoment(ms) {
  if (!isPositiveMs(ms)) return '';
  const p = getUtc8Parts(ms);
  const dayKey = (t) => Math.floor((t + UTC8_OFFSET_MS) / 86_400_000);
  const diffDays = dayKey(ms) - dayKey(getServerNowMs());
  if (diffDays === 0) return `今天 ${p.H}:${p.M}`;
  if (diffDays === 1) return `明天 ${p.H}:${p.M}`;
  return `${p.m}-${p.d} ${WEEKDAYS[p.wd]} ${p.H}:${p.M}`;
}

function toUtc8InputValue(ms) {
  const p = getUtc8Parts(ms);
  return `${p.y}-${p.m}-${p.d}T${p.H}:${p.M}`;
}

function formatRelativeTime(ms) {
  if (!isPositiveMs(ms)) return '从未上报';
  const diffSec = Math.max(0, Math.floor((getServerNowMs() - ms) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) {
    const h = Math.floor(diffSec / 3600);
    const m = Math.floor((diffSec % 3600) / 60);
    return m > 0 ? `${h} 小时 ${m} 分钟前` : `${h} 小时前`;
  }
  return `${Math.floor(diffSec / 86400)} 天前`;
}

function formatCountdown(targetMs) {
  if (!isPositiveMs(targetMs)) return '重置时间未知';
  const diffMs = targetMs - getServerNowMs();
  if (diffMs <= 0) return '即将重置';
  const totalSec = Math.floor(diffMs / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (days > 0) return `${days} 天 ${pad2(hours)} 时 ${pad2(mins)} 分后重置`;
  if (hours > 0) return `${hours} 时 ${pad2(mins)} 分 ${pad2(secs)} 秒后重置`;
  return `${mins} 分 ${pad2(secs)} 秒后重置`;
}

function formatCompactTokens(n) {
  const val = Number(n) || 0;
  if (val >= 1e9) return `${(val / 1e9).toFixed(2)}B`;
  if (val >= 1e6) return `${(val / 1e6).toFixed(2)}M`;
  if (val >= 1e3) return `${(val / 1e3).toFixed(1)}K`;
  return String(Math.round(val));
}

function formatExactNumber(n) {
  return (Number(n) || 0).toLocaleString('zh-CN');
}

function formatUsd(n) {
  const val = Number(n) || 0;
  if (val === 0) return '$0.00';
  if (val < 0.01) return `$${val.toFixed(4)}`;
  if (val < 100) return `$${val.toFixed(2)}`;
  return `$${val.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** Capacity / budget style USD: "$2,400" · "$49.1" · "$4.20" */
function formatUsdCap(n) {
  const val = Number(n);
  if (!Number.isFinite(val)) return '—';
  const abs = Math.abs(val);
  if (abs >= 100) return `$${Math.round(val).toLocaleString('en-US')}`;
  if (abs >= 10) return `$${val.toFixed(1).replace(/\.0$/, '')}`;
  return `$${val.toFixed(2)}`;
}

/** Percent of a full pool; small values keep 2 decimals so 0.18% is not shown as 0.2% */
function formatPoolPct(n) {
  const v = Number(n);
  if (n == null || !Number.isFinite(v)) return '—';
  if (v !== 0 && Math.abs(v) < 1) return `${v.toFixed(2)}%`;
  return `${v.toFixed(1)}%`;
}

function formatShares(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  return `${Number.isInteger(v) ? v : v.toFixed(1).replace(/\.0$/, '')}x`;
}

function formatMultiplier(n) {
  const v = Number(n);
  if (n == null || !Number.isFinite(v) || v <= 0) return '—';
  const rounded = Math.round(v * 100) / 100;
  return `${Number.isInteger(rounded) ? rounded : String(rounded)}×`;
}

function hasDualCostDiff(quotaUsd, rawUsd) {
  if (rawUsd == null || quotaUsd == null) return false;
  const q = Number(quotaUsd);
  const r = Number(rawUsd);
  return Number.isFinite(q) && Number.isFinite(r) && Math.abs(q - r) >= 0.05;
}

function weightSourceMeta(source) {
  return WEIGHT_SOURCE_META[source] || WEIGHT_SOURCE_META.default;
}

function formatWeightAutoText(w) {
  const autoMult = w?.auto_multiplier != null && Number.isFinite(Number(w.auto_multiplier))
    ? Number(w.auto_multiplier)
    : null;
  if (autoMult == null) return '默认 1×';
  const parts = [];
  const samples = Number(w.auto_samples) || 0;
  const devs = Number(w.auto_device_count) || 0;
  if (samples > 0) parts.push(`${samples} 样本`);
  if (devs > 0) parts.push(`${devs} 设备`);
  return parts.length > 0
    ? `自动 ${formatMultiplier(autoMult)} (${parts.join(' · ')})`
    : `自动 ${formatMultiplier(autoMult)}`;
}

function formatPct(n, digits = 1) {
  if (n == null || !Number.isFinite(Number(n))) return '—';
  return `${Number(n).toFixed(digits)}%`;
}

function clampPct(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(100, v));
}

function getQuotaTone(pct, isStale) {
  if (isStale || pct == null || !Number.isFinite(Number(pct))) return 'stale';
  const v = Number(pct);
  if (v > 50) return 'green';
  if (v >= 20) return 'amber';
  return 'red';
}

function isSnapshotStale(snap) {
  if (!snap) return true;
  if (snap.is_stale) return true;
  const obs = Number(snap.observed_at_ms);
  if (!isPositiveMs(obs)) return true;
  return (getServerNowMs() - obs) > QUOTA_STALE_MS;
}

function safeColor(c, fallback = '#3b82f6') {
  return typeof c === 'string' && HEX_COLOR_RE.test(c) ? c : fallback;
}

const SEMVER_CORE_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/;

function parseSemverTuple(raw) {
  const m = SEMVER_CORE_RE.exec(String(raw ?? '').trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a, b) {
  const ta = parseSemverTuple(a);
  const tb = parseSemverTuple(b);
  if (!ta || !tb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (ta[i] < tb[i]) return -1;
    if (ta[i] > tb[i]) return 1;
  }
  return 0;
}

function safeHttpsUrl(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' || !u.hostname) return '';
    if (u.username || u.password) return '';
    return u.href;
  } catch {
    return '';
  }
}

function getMemberColor(member, index = 0) {
  if (member && typeof member.avatar_color === 'string' && HEX_COLOR_RE.test(member.avatar_color)) {
    return member.avatar_color;
  }
  return FALLBACK_COLORS[index % FALLBACK_COLORS.length];
}

/* ---------- Member identity (long Gmail addresses) ---------- */

function parseIdentity(name) {
  const s = String(name ?? '').trim();
  if (!s) return { full: '未知成员', local: '未知成员', domain: '' };
  const at = s.lastIndexOf('@');
  if (at > 0 && at < s.length - 1) {
    return { full: s, local: s.slice(0, at), domain: s.slice(at) };
  }
  return { full: s, local: s, domain: '' };
}

function getInitialChar(name) {
  const { local } = parseIdentity(name);
  const ch = Array.from(local.replace(/^[^\p{L}\p{N}]+/u, ''))[0] || Array.from(local)[0] || '?';
  return ch.toUpperCase();
}

/**
 * Render a member name that never breaks layout:
 *  - local part truncates with ellipsis, "@domain" is dimmed (or hidden when compact)
 *  - full address is always available via the title tooltip
 */
function memberNameHtml(name, { compact = false } = {}) {
  const id = parseIdentity(name);
  const useCompact = compact && state.compactNamesSafe;
  return `<span class="mname${useCompact ? ' is-compact' : ''}" title="${escapeHtml(id.full)}">`
    + `<span class="mname-local">${escapeHtml(id.local)}</span>`
    + (id.domain ? `<span class="mname-domain">${escapeHtml(id.domain)}</span>` : '')
    + '</span>';
}

function avatarHtml(name, color, sizeCls = '') {
  return `<span class="avatar ${sizeCls}" style="--c: ${escapeHtml(safeColor(color))};" aria-hidden="true">${escapeHtml(getInitialChar(name))}</span>`;
}

function dotHtml(color) {
  return `<span class="avatar-dot" style="--c: ${escapeHtml(safeColor(color))};" aria-hidden="true"></span>`;
}

/** Plain-text short name for places without hover (e.g. chart tooltip) */
function shortNameText(name) {
  const id = parseIdentity(name);
  return state.compactNamesSafe ? id.local : id.full;
}

function computeCompactNamesSafe(members) {
  const seen = new Set();
  for (const m of members) {
    const local = parseIdentity(m.display_name).local.toLowerCase();
    if (seen.has(local)) return false;
    seen.add(local);
  }
  return true;
}

/* ============================================================================
 * Toast & Theme Management
 * ============================================================================ */

function showToast(message, type = 'info') {
  const host = $('toast-container');
  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  el.setAttribute('role', type === 'error' ? 'alert' : 'status');
  el.textContent = message;
  host.appendChild(el);
  setTimeout(() => {
    el.classList.add('is-leaving');
    setTimeout(() => el.remove(), 220);
  }, type === 'error' ? 5200 : 3600);
}

function resolveInitialTheme() {
  let saved = null;
  try { saved = localStorage.getItem(THEME_STORAGE_KEY); } catch { /* storage blocked */ }
  if (saved === 'light' || saved === 'dark') return saved;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function applyTheme(theme, persist = false) {
  document.documentElement.setAttribute('data-theme', theme);
  if (persist) {
    try { localStorage.setItem(THEME_STORAGE_KEY, theme); } catch { /* storage blocked */ }
  }
  const btn = $('theme-toggle-btn');
  if (btn) {
    const label = theme === 'dark' ? '切换到浅色主题' : '切换到深色主题';
    btn.setAttribute('aria-label', label);
    btn.title = label;
  }
  const iconEl = $('theme-icon');
  if (!iconEl) return;
  // Static SVG markup only (no dynamic data)
  iconEl.innerHTML = theme === 'dark'
    ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41"/></svg>'
    : '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';
}

/* ============================================================================
 * HTTP Client & Auth Flow
 * ============================================================================ */

async function apiFetch(path, options = {}) {
  const init = {
    credentials: 'same-origin',
    headers: {
      Accept: 'application/json',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
    ...options,
  };
  const res = await fetch(path, init);
  let payload = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  if (!res.ok) {
    const err = new Error(payload?.error?.message || `请求失败 (${res.status})`);
    err.status = res.status;
    err.code = payload?.error?.code || 'HTTP_ERROR';
    throw err;
  }
  return payload;
}

function showView(viewName) {
  $('boot-screen').classList.toggle('hidden', viewName !== 'boot');
  $('auth-view').classList.toggle('hidden', viewName !== 'auth');
  $('dashboard-view').classList.toggle('hidden', viewName !== 'dashboard');
  if (viewName !== 'dashboard') {
    closeAllModals();
  }
}

function setAuthError(msg) {
  const el = $('auth-error');
  if (!msg) {
    el.textContent = '';
    el.classList.add('hidden');
  } else {
    el.textContent = msg;
    el.classList.remove('hidden');
  }
}

function setRole(role, adminConfigured) {
  const next = role === 'admin' ? 'admin' : (role === 'viewer' ? 'viewer' : null);
  if (typeof adminConfigured === 'boolean') state.adminConfigured = adminConfigured;
  if (next === state.role) return;
  state.role = next;
  applyRoleUI();
}

function isAdmin() {
  return state.role === 'admin';
}

/** Viewer: management entry points are removed entirely (server enforces 403 regardless). */
function applyRoleUI() {
  const admin = isAdmin();
  document.querySelectorAll('.admin-only').forEach((el) => el.classList.toggle('hidden', !admin));
  $('role-badge').classList.toggle('hidden', !admin);
  if (!admin) closeAllModals();
}

/** Shared handling for management API failures (401 → re-login, 403 → downgrade to viewer). */
function handleManageError(err, fallbackPrefix = '操作失败') {
  if (err.status === 401) {
    state.authenticated = false;
    setRole(null);
    stopTimers();
    showView('auth');
    setAuthError('登录已过期，请重新输入家庭口令。');
    return true;
  }
  if (err.status === 403) {
    setRole('viewer');
    showToast('需要家庭管理员权限：当前口令为只读成员口令', 'error');
    return true;
  }
  showToast(`${fallbackPrefix}：${err.message}`, 'error');
  return false;
}

async function loginWithToken(token) {
  const res = await apiFetch('/api/v1/auth/login', {
    method: 'POST',
    body: JSON.stringify({ token }),
  });
  state.authenticated = true;
  setRole(res?.role || 'viewer');
}

async function bootstrapAuth() {
  const url = new URL(window.location.href);
  const magicToken = url.searchParams.get('token');

  if (magicToken) {
    // Strip ?token immediately from address bar & history before network round-trip
    url.searchParams.delete('token');
    const cleanUrl = `${url.pathname}${url.search}${url.hash}`;
    window.history.replaceState(null, '', cleanUrl || '/');

    try {
      await loginWithToken(magicToken.trim());
      showToast('已通过书签链接自动登录', 'success');
    } catch (err) {
      showView('auth');
      setAuthError(err.status === 401 ? '书签中的家庭口令无效，请重新输入。' : err.message);
      return;
    }
  }

  try {
    const me = await apiFetch('/api/v1/auth/me');
    if (Number.isFinite(me.server_time_ms)) {
      state.clockOffsetMs = me.server_time_ms - Date.now();
    }
    if (!state.poolModeInitialized && (me.pool_mode === 'shared' || me.pool_mode === 'per_member')) {
      state.poolMode = me.pool_mode;
      state.poolModeInitialized = true;
      syncToolbarUI();
    }
    if (me.authenticated) {
      state.authenticated = true;
      setRole(me.role || 'viewer', me.admin_configured);
      showView('dashboard');
      startTimers();
      await fetchDashboardSummary();
    } else {
      state.authenticated = false;
      showView('auth');
      $('viewer-token-input')?.focus();
    }
  } catch (err) {
    showView('auth');
    setAuthError(`无法连接服务端：${err.message}`);
  }
}

/* ============================================================================
 * Dashboard Data Fetching & State Sync
 * ============================================================================ */

function syncSegmented(selector, isActiveFn) {
  document.querySelectorAll(selector).forEach((btn) => {
    const isActive = isActiveFn(btn);
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-pressed', String(isActive));
  });
}

function syncToolbarUI() {
  syncSegmented('#range-switcher .seg-btn', (btn) => !state.cycleId && btn.dataset.range === state.range);
  syncSegmented('#pool-filter .seg-btn', (btn) => btn.dataset.pool === state.pool);
  syncSegmented('#pool-mode-toggle .seg-btn', (btn) => btn.dataset.poolMode === state.poolMode);

  const histSelect = $('history-cycle-select');
  if (histSelect) {
    histSelect.classList.toggle('active', Boolean(state.cycleId));
    histSelect.value = state.cycleId ? String(state.cycleId) : '';
  }
}

async function fetchDashboardSummary({ silent = false } = {}) {
  if (!state.authenticated) return;
  state.loading = true;
  const refreshIcon = $('refresh-icon');
  const refreshBtn = $('refresh-btn');
  if (refreshIcon && !silent) refreshIcon.classList.add('spinning');
  if (refreshBtn) refreshBtn.disabled = true;

  const params = new URLSearchParams();
  params.set('range', state.range);
  params.set('pool', state.pool);
  params.set('pool_mode', state.poolMode);
  if (state.cycleId) {
    params.set('cycle_id', String(state.cycleId));
  }

  try {
    const data = await apiFetch(`/api/v1/dashboard/summary?${params.toString()}`);
    if (Number.isFinite(data?.meta?.server_time_ms)) {
      state.clockOffsetMs = data.meta.server_time_ms - Date.now();
    }
    if (!state.poolModeInitialized && data?.meta?.pool_mode) {
      state.poolMode = data.meta.pool_mode;
      state.poolModeInitialized = true;
    }
    if (data?.meta?.role) setRole(data.meta.role, data.meta.admin_configured);
    state.summary = data;
    state.lastFetchedAtMs = Date.now();
    $('dashboard-error').classList.add('hidden');
    syncToolbarUI();
    renderAll();
  } catch (err) {
    if (err.status === 401) {
      state.authenticated = false;
      setRole(null);
      stopTimers();
      showView('auth');
      setAuthError('登录已过期，请重新输入家庭口令。');
      return;
    }
    $('dashboard-error-text').textContent = `看板数据加载失败：${err.message}`;
    $('dashboard-error').classList.remove('hidden');
    if (!silent) showToast(`刷新失败：${err.message}`, 'error');
  } finally {
    state.loading = false;
    if (refreshIcon) refreshIcon.classList.remove('spinning');
    if (refreshBtn) refreshBtn.disabled = false;
  }
}

/* ============================================================================
 * Renderers
 * ============================================================================ */

function renderAll() {
  const data = state.summary;
  if (!data) return;

  state.compactNamesSafe = computeCompactNamesSafe(Array.isArray(data.members) ? data.members : []);

  renderHeaderMeta(data);
  renderHistoryCycleOptions(data);
  renderHeroPools(data);
  renderKpiStrip(data);
  renderAllocation(data);
  renderModelsTable(data);
  renderDevicesPanel(data);
  tickCountdowns();
}

function renderHeaderMeta(data) {
  const meta = data.meta || {};
  const tierName = (data.shared_pools || []).find((p) => p.tier_name)?.tier_name || 'Ultra 20x';
  $('plan-badge').textContent = tierName;

  const tz = meta.timezone || 'Asia/Shanghai';
  const tzLabel = tz === 'Asia/Shanghai' ? '北京时间' : tz;
  $('sync-meta-line').textContent = `数据更新于 ${formatUtc8Time(getServerNowMs())} · ${tzLabel} (UTC+8)`;

  // Window summary pill
  const win = meta.window || {};
  const fromStr = win.effective_from_ms ? formatUtc8DateTime(win.effective_from_ms) : '—';
  const toStr = win.effective_to_ms && !(Math.abs(win.effective_to_ms - getServerNowMs()) < 120_000)
    ? formatUtc8DateTime(win.effective_to_ms)
    : '现在';
  $('window-summary-pill').textContent = `统计窗口 ${fromStr} → ${toStr}`;

  // Historical cycle banner
  const histBanner = $('history-banner');
  if (state.cycleId) {
    const selected = (data.cycles || []).find((c) => Number(c.cycle_id) === Number(state.cycleId));
    const poolName = selected ? (POOL_LABELS[selected.pool_key] || selected.pool_key) : '';
    const numStr = selected ? `#${selected.cycle_number}` : `#${state.cycleId}`;
    const startStr = selected ? formatUtc8DateTime(selected.cycle_start_ms) : fromStr;
    const endStr = selected?.cycle_end_ms ? formatUtc8DateTime(selected.cycle_end_ms) : '进行中';
    const reasonStr = selected ? (OPEN_REASON_LABELS[selected.open_reason] || selected.open_reason || '') : '';
    $('history-banner-text').textContent = `正在查看历史周期：${poolName} 周期 ${numStr}（${startStr} ~ ${endStr}${reasonStr ? ` · ${reasonStr}` : ''}）`;
    histBanner.classList.remove('hidden');
  } else {
    histBanner.classList.add('hidden');
  }
}

function renderHistoryCycleOptions(data) {
  const select = $('history-cycle-select');
  const cycles = Array.isArray(data.cycles) ? data.cycles : [];
  const currentVal = state.cycleId ? String(state.cycleId) : '';

  const opts = [`<option value="">${cycles.length ? `历史周期（${cycles.length}）` : '历史周期'}</option>`];
  for (const c of cycles) {
    const poolLabel = POOL_LABELS[c.pool_key] || c.pool_key;
    const start = formatUtc8DateTime(c.cycle_start_ms);
    const end = c.cycle_end_ms ? formatUtc8DateTime(c.cycle_end_ms) : '进行中';
    const reason = OPEN_REASON_SHORT[c.open_reason] || '激活';
    const tag = c.is_active ? ' · 当前' : '';
    const text = `${poolLabel} #${c.cycle_number} · ${start} ~ ${end} · ${reason}${tag}`;
    opts.push(`<option value="${escapeHtml(c.cycle_id)}">${escapeHtml(text)}</option>`);
  }
  select.innerHTML = opts.join('');
  select.value = currentVal;
  select.classList.toggle('active', Boolean(currentVal));
}

/**
 * One quota gauge: big tabular percentage, threshold-ticked bar, live countdown + absolute reset time.
 */
function renderGaugeHtml(title, pct, resetMs, stale, { compact = false } = {}) {
  const hasPct = pct != null && Number.isFinite(Number(pct));
  const tone = getQuotaTone(pct, stale);
  const clamped = hasPct ? clampPct(pct) : 0;
  const hasReset = isPositiveMs(resetMs);
  const resetAttr = hasReset ? `data-reset-ms="${escapeHtml(resetMs)}"` : '';
  const countdownText = hasReset ? formatCountdown(resetMs) : '暂无重置时间';
  const numText = hasPct ? Number(pct).toFixed(1) : '—';
  const ariaText = hasPct ? `${title}剩余 ${numText}%${stale ? '（数据陈旧）' : ''}` : `${title}暂无数据`;

  return `
    <div class="gauge${compact ? ' is-compact' : ''}">
      <div class="gauge-head">
        <div class="gauge-label">
          <span class="gauge-title">${escapeHtml(title)}</span>
          <span class="gauge-sub">${stale && hasPct ? '剩余 · 快照陈旧' : '剩余'}</span>
        </div>
        <div class="gauge-value tone-${tone}">
          <span class="gauge-num">${escapeHtml(numText)}</span>${hasPct ? '<span class="gauge-unit">%</span>' : ''}
        </div>
      </div>
      <div class="progress-track" role="progressbar" aria-valuenow="${clamped.toFixed(1)}" aria-valuemin="0" aria-valuemax="100" aria-label="${escapeHtml(ariaText)}">
        <div class="progress-fill tone-${tone}" style="width: ${clamped.toFixed(2)}%;"></div>
      </div>
      <div class="gauge-foot">
        <span class="gauge-cd">${ICON_CLOCK}<span ${resetAttr}>${escapeHtml(countdownText)}</span></span>
        ${hasReset ? `<span class="gauge-abs">${escapeHtml(formatResetMoment(resetMs))}</span>` : ''}
      </div>
    </div>
  `;
}

function freshnessBadgeHtml(observedMs, stale, { short = false } = {}) {
  if (!isPositiveMs(observedMs)) {
    return `<span class="badge badge-stale"><span class="fresh-dot stale" aria-hidden="true"></span>${short ? '未上报' : '等待上报'}</span>`;
  }
  if (stale) {
    return `<span class="badge badge-stale" title="最近快照：${escapeHtml(formatUtc8DateTime(observedMs))}"><span class="fresh-dot stale" aria-hidden="true"></span>数据陈旧 · <span data-rel-ms="${escapeHtml(observedMs)}">${escapeHtml(formatRelativeTime(observedMs))}</span></span>`;
  }
  return `<span class="badge badge-green" title="快照时间：${escapeHtml(formatUtc8DateTime(observedMs))}"><span class="fresh-dot live" aria-hidden="true"></span><span data-rel-ms="${escapeHtml(observedMs)}">${escapeHtml(formatRelativeTime(observedMs))}</span></span>`;
}

function renderHeroPools(data) {
  const container = $('hero-pools-container');
  const titleEl = $('section-pools-title');
  const subEl = $('section-pools-subtitle');

  if (state.poolMode === 'per_member') {
    titleEl.textContent = '各成员额度快照';
    subEl.textContent = '按成员分别查看各自上报的 Gemini / Claude & GPT 的 5 小时与周额度剩余';
    container.classList.add('per-member-grid');
    renderPerMemberPools(container, data);
    return;
  }

  const memberCount = Number(data.kpis?.total_members) || (Array.isArray(data.members) ? data.members.length : 0);
  titleEl.textContent = '家庭共享额度池';
  subEl.textContent = `${memberCount > 0 ? `${memberCount} 位成员` : '全家'}共用一个 20x 额度池 · 自动采用最新的官方快照 · 倒计时按服务器时钟校准`;
  container.classList.remove('per-member-grid');

  const pools = Array.isArray(data.shared_pools) ? data.shared_pools : [];
  const activeCycles = data.active_cycles || {};

  // Canonical order: gemini, claude_gpt; filter if pool filter is specific
  const canonicalKeys = state.pool === 'all' ? ['gemini', 'claude_gpt'] : [state.pool];
  const byKey = new Map(pools.map((p) => [p.pool_key, p]));

  if (pools.length === 0 && Object.keys(activeCycles).length === 0) {
    container.innerHTML = `
      <div class="empty-state span-all">
        <strong>尚无额度池快照</strong>
        任意一位成员的设备完成首次采集后，这里会实时显示 Gemini 与 Claude &amp; GPT 共享额度池的状态。
      </div>
    `;
    return;
  }

  const cardsHtml = canonicalKeys.map((poolKey, cardIdx) => {
    const p = byKey.get(poolKey) || {
      pool_key: poolKey,
      pool_family: POOL_LABELS[poolKey] || poolKey,
      remaining_5h_pct: null,
      reset_5h_ms: null,
      remaining_weekly_pct: null,
      reset_weekly_ms: null,
      tier_name: null,
      is_stale: true,
      observed_at_ms: null,
      reported_by_display_name: null,
      reported_by_device: null,
      cycle_usage: null,
    };
    const cycle = activeCycles[poolKey] || null;
    const stale = isSnapshotStale(p);
    const hasSnapshot = isPositiveMs(p.observed_at_ms);
    const poolName = p.pool_family || POOL_LABELS[poolKey] || poolKey;

    const reasonKey = cycle?.open_reason || '';
    const reasonBadge = reasonKey === 'bonus_early_reset'
      ? `<span class="badge badge-bonus">${escapeHtml(OPEN_REASON_LABELS.bonus_early_reset)}</span>`
      : reasonKey
        ? `<span class="badge badge-neutral">${escapeHtml(OPEN_REASON_LABELS[reasonKey] || reasonKey)}</span>`
        : '';

    const cycleStrip = cycle ? `
      <div class="pool-cycle-strip">
        <div class="pool-cycle-meta">
          <span>周期 <strong>#${escapeHtml(cycle.cycle_number)}</strong></span>
          <span class="sep-dot" aria-hidden="true">·</span>
          <span>起点 ${escapeHtml(formatUtc8DateTime(cycle.cycle_start_ms))}</span>
          ${reasonBadge}
        </div>
        ${cycle.note ? `<span class="pool-cycle-note" title="${escapeHtml(cycle.note)}">${escapeHtml(cycle.note)}</span>` : ''}
      </div>
    ` : '';

    const cu = p.cycle_usage;
    const usageRow = cu ? `
      <div class="pool-cycle-stats" aria-label="本周期用量">
        <div class="mini-stat"><span class="mini-stat-label">本周期调用</span><span class="mini-stat-value">${escapeHtml(formatExactNumber(cu.calls))}</span></div>
        <div class="mini-stat"><span class="mini-stat-label">总 Token</span><span class="mini-stat-value" title="${escapeHtml(formatExactNumber(cu.total_tokens))}">${escapeHtml(formatCompactTokens(cu.total_tokens))}</span></div>
        <div class="mini-stat"><span class="mini-stat-label"><span class="tok-swatch tok-input" aria-hidden="true"></span>非缓存输入</span><span class="mini-stat-value" title="${escapeHtml(formatExactNumber(cu.uncached_tokens))}">${escapeHtml(formatCompactTokens(cu.uncached_tokens))}</span></div>
        <div class="mini-stat"><span class="mini-stat-label">估算费用</span><span class="mini-stat-value">${escapeHtml(formatUsd(cu.cost_usd))}</span></div>
      </div>
    ` : '';

    const reporterName = p.reported_by_display_name || p.reported_by_member || '未知成员';
    const footer = hasSnapshot
      ? `
        <span class="pool-footer-label">最新快照来自</span>
        ${memberNameHtml(reporterName, { compact: true })}
        <span class="sep-dot" aria-hidden="true">·</span>
        <span class="pool-footer-device" title="${escapeHtml(p.reported_by_device || '未知设备')}">${escapeHtml(p.reported_by_device || '未知设备')}</span>
        <span class="sep-dot hide-xs" aria-hidden="true">·</span>
        <span class="pool-footer-time">${escapeHtml(formatUtc8DateTime(p.observed_at_ms))}</span>
      `
      : '<span>尚未收到这个额度池的官方快照</span>';

    return `
      <article class="pool-card pool-${escapeHtml(poolKey)} ${stale ? 'is-stale' : ''}" style="animation-delay: ${cardIdx * 40}ms;" aria-label="${escapeHtml(poolName)} 额度池">
        <div class="pool-card-top">
          <div class="pool-identity">
            <span class="pool-mark" aria-hidden="true">${escapeHtml(POOL_MARKS[poolKey] || '·')}</span>
            <h3 class="pool-name">${escapeHtml(poolName)}</h3>
            ${p.tier_name ? `<span class="badge badge-pool-${escapeHtml(poolKey)}">${escapeHtml(p.tier_name)}</span>` : ''}
          </div>
          <div class="pool-status-wrap">
            ${freshnessBadgeHtml(p.observed_at_ms, stale)}
          </div>
        </div>

        <div class="gauges">
          ${renderGaugeHtml('5 小时窗口', p.remaining_5h_pct, p.reset_5h_ms, stale)}
          ${renderGaugeHtml('周额度', p.remaining_weekly_pct, p.reset_weekly_ms, stale)}
        </div>

        ${cycleStrip}
        ${usageRow}

        <div class="pool-footer">${footer}</div>
      </article>
    `;
  });

  container.innerHTML = cardsHtml.join('');
}

function renderPerMemberPools(container, data) {
  const members = Array.isArray(data.members) ? data.members : [];
  if (members.length === 0) {
    container.innerHTML = `
      <div class="empty-state span-all">
        <strong>暂无成员记录</strong>
        请先用 <code>manage-members.mjs</code> 添加家庭成员，并在成员设备上完成首次上报。
      </div>
    `;
    return;
  }

  const targetKeys = state.pool === 'all' ? ['gemini', 'claude_gpt'] : [state.pool];
  container.innerHTML = members.map((m, idx) => {
    const color = getMemberColor(m, idx);
    const snapMap = new Map((m.quota_snapshots || []).map((s) => [s.pool_key, s]));
    const subPoolsHtml = targetKeys.map((poolKey) => {
      const s = snapMap.get(poolKey);
      const stale = isSnapshotStale(s);
      return `
        <div class="member-subpool">
          <div class="member-subpool-head">
            <span class="badge badge-pool-${escapeHtml(poolKey)}"><span class="pool-glyph pool-glyph-${escapeHtml(poolKey)}" aria-hidden="true"></span>${escapeHtml(POOL_LABELS[poolKey] || poolKey)}</span>
            ${freshnessBadgeHtml(s?.observed_at_ms ?? null, stale, { short: true })}
          </div>
          <div class="gauges">
            ${renderGaugeHtml('5 小时', s?.remaining_5h_pct ?? null, s?.reset_5h_ms ?? null, stale, { compact: true })}
            ${renderGaugeHtml('周额度', s?.remaining_weekly_pct ?? null, s?.reset_weekly_ms ?? null, stale, { compact: true })}
          </div>
        </div>
      `;
    }).join('');

    const lastSeen = isPositiveMs(m.last_seen_at)
      ? `最近活跃 <span data-rel-ms="${escapeHtml(m.last_seen_at)}">${escapeHtml(formatRelativeTime(m.last_seen_at))}</span>`
      : '尚未同步';

    return `
      <article class="pool-card is-member" style="--pool-accent: ${escapeHtml(color)}; animation-delay: ${idx * 40}ms;">
        <div class="member-pool-header">
          <div class="member-ident">
            ${avatarHtml(m.display_name, color, 'avatar-lg')}
            <div class="member-ident-text">
              <h3 class="member-name-h">${memberNameHtml(m.display_name)}</h3>
              <span class="member-ident-sub">${escapeHtml(m.device_count || 0)} 台设备 · ${lastSeen}</span>
            </div>
          </div>
          <span class="badge badge-neutral" title="当前范围估算费用">${escapeHtml(formatUsd(m.cost_usd))}</span>
        </div>
        ${subPoolsHtml}
      </article>
    `;
  }).join('');
}

function tokenBarHtml(input, cache, output, extraCls = '') {
  const a = Math.max(0, Number(input) || 0);
  const b = Math.max(0, Number(cache) || 0);
  const c = Math.max(0, Number(output) || 0);
  const sum = a + b + c;
  if (sum <= 0) return `<div class="tok-bar ${extraCls}" aria-hidden="true"></div>`;
  const pa = (a / sum) * 100;
  const pb = (b / sum) * 100;
  const pc = (c / sum) * 100;
  const title = `非缓存输入 ${pa.toFixed(1)}% · 缓存读取 ${pb.toFixed(1)}% · 输出 ${pc.toFixed(1)}%`;
  return `<div class="tok-bar ${extraCls}" title="${escapeHtml(title)}" aria-hidden="true">`
    + `<span class="tok-input" style="width: ${pa.toFixed(2)}%;"></span>`
    + `<span class="tok-cache" style="width: ${pb.toFixed(2)}%;"></span>`
    + `<span class="tok-output" style="width: ${pc.toFixed(2)}%;"></span>`
    + '</div>';
}

function renderKpiStrip(data) {
  const k = data.kpis || {};
  const lp = k.lowest_pool;

  let lowestHtml = `
    <div class="kpi-value is-muted">暂无快照</div>
    <div class="kpi-sub">等待设备上报额度百分比</div>
  `;
  if (lp && lp.remaining_pct != null && Number.isFinite(Number(lp.remaining_pct))) {
    const tone = getQuotaTone(lp.remaining_pct, false);
    const winLabel = lp.window_type === '5h' ? '5 小时窗口' : '周额度';
    const hasReset = isPositiveMs(lp.reset_ms);
    lowestHtml = `
      <div class="kpi-value-row">
        <span class="kpi-value tone-${tone}">${escapeHtml(formatPct(lp.remaining_pct))}</span>
        <span class="badge badge-pool-${escapeHtml(lp.pool_key)}">${escapeHtml(lp.pool_family || POOL_LABELS[lp.pool_key] || lp.pool_key)}</span>
      </div>
      <div class="kpi-sub">
        <span class="kpi-sub-item">${escapeHtml(winLabel)}</span>
        ${hasReset ? `<span class="sep-dot" aria-hidden="true">·</span><span class="kpi-sub-item" data-reset-ms="${escapeHtml(lp.reset_ms)}">${escapeHtml(formatCountdown(lp.reset_ms))}</span>` : ''}
      </div>
    `;
  }

  const unpriced = Number(k.unpriced_calls) || 0;
  const totalsQuotaUsd = data.totals?.quota_cost_usd ?? k.quota_cost_usd;
  const kpiDualCost = hasDualCostDiff(totalsQuotaUsd, k.cost_usd);

  $('kpi-strip').innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label">
        <span>家庭总 Token</span>
        <span class="badge badge-green" title="缓存读取 ÷（非缓存输入 + 缓存读取）">缓存命中 ${escapeHtml(formatPct(k.cache_hit_pct ?? 0))}</span>
      </div>
      <div class="kpi-value" title="${escapeHtml(formatExactNumber(k.total_tokens))} tokens">${escapeHtml(formatCompactTokens(k.total_tokens))}</div>
      ${tokenBarHtml(k.input_tokens, k.cache_read_tokens, k.output_tokens)}
      <div class="kpi-sub">
        <span class="kpi-sub-item"><span class="tok-swatch tok-input" aria-hidden="true"></span>非缓存 ${escapeHtml(formatCompactTokens(k.input_tokens))}</span>
        <span class="kpi-sub-item"><span class="tok-swatch tok-cache" aria-hidden="true"></span>缓存读 ${escapeHtml(formatCompactTokens(k.cache_read_tokens))}</span>
        <span class="kpi-sub-item"><span class="tok-swatch tok-output" aria-hidden="true"></span>输出 ${escapeHtml(formatCompactTokens(k.output_tokens))}</span>
      </div>
    </div>

    <div class="kpi-card">
      <div class="kpi-label">
        <span>估算 API 费用</span>
        <span class="badge badge-accent" title="与不使用缓存相比节省的估算费用">缓存省下 ${escapeHtml(formatUsd(k.saved_cost_usd))}</span>
      </div>
      <div class="kpi-value">${escapeHtml(formatUsd(k.cost_usd))}</div>
      <div class="kpi-sub">
        <span class="kpi-sub-item">按公开 API 阶段单价估算</span>
        ${kpiDualCost ? `<span class="kpi-sub-item kpi-quota-note" title="按各模型扣额倍率折算后的配额等效总花费">配额等效 ${escapeHtml(formatUsd(totalsQuotaUsd))}</span>` : ''}
        ${unpriced > 0 ? `<span class="badge badge-amber">${escapeHtml(unpriced)} 次未定价</span>` : ''}
      </div>
    </div>

    <div class="kpi-card">
      <div class="kpi-label">
        <span>调用次数</span>
        <span class="badge badge-neutral">${escapeHtml(k.active_members ?? 0)} / ${escapeHtml(k.total_members ?? 0)} 人活跃</span>
      </div>
      <div class="kpi-value">${escapeHtml(formatExactNumber(k.calls))}</div>
      <div class="kpi-sub">
        <span class="kpi-sub-item">其中思考 Token ${escapeHtml(formatCompactTokens(k.thinking_tokens))}</span>
      </div>
    </div>

    <div class="kpi-card">
      <div class="kpi-label">
        <span>最紧张的额度</span>
        <span class="badge badge-neutral">实时预警</span>
      </div>
      ${lowestHtml}
    </div>
  `;
}

/* ---------- Quota allocation: interactive counter-clockwise Donut + Red-Line Bullet Chart (v1.2) ---------- */

const BULLET_MAX_SCALE = 150; // 0%..150% normalized personal quota; 80% warn at 53.3%, 100% red line at 66.7%

function allocationTitleText(qa) {
  if (state.cycleId) return '所选周期成员额度占比';
  const range = qa?.range || state.range;
  if (qa?.window === '5h' || range === '5h') return '当前 5 小时成员额度占比';
  if (range === 'cycle') return '本周期成员额度占比';
  const label = { today: '今天', '7d': '近 7 天', '30d': '近 30 天' }[range] || '';
  return `${label}成员额度占比`;
}

function donutPolar(cx, cy, r, deg) {
  const rad = ((deg - 90) * Math.PI) / 180;
  return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
}

/** Counter-clockwise arc from 12 o'clock (startPct -> endPct in 0..100). */
function donutArcCcw(cx, cy, r, startPct, endPct) {
  const clampedEnd = Math.min(startPct + 99.95, endPct);
  if (clampedEnd <= startPct) return '';
  const a0 = -(startPct / 100) * 360;
  const a1 = -(clampedEnd / 100) * 360;
  const p0 = donutPolar(cx, cy, r, a0);
  const p1 = donutPolar(cx, cy, r, a1);
  const large = Math.abs(a1 - a0) > 180 ? 1 : 0;
  return `M ${p0.x.toFixed(2)} ${p0.y.toFixed(2)} A ${r} ${r} 0 ${large} 0 ${p1.x.toFixed(2)} ${p1.y.toFixed(2)}`;
}

function buildMemberDetailHtml(m, color, memberSummary, is5h) {
  const status = m.status === 'over' || m.status === 'warning' ? m.status : 'ok';
  const usedOfAllow = Number(m.used_of_allowance_pct) || 0;
  const usedQuotaUsd = m.used_quota_usd ?? m.used_cost_usd;
  const dualDiff = hasDualCostDiff(usedQuotaUsd, m.raw_api_cost_usd);
  const remainUsd = Number.isFinite(Number(m.remaining_usd)) ? formatUsdCap(m.remaining_usd) : '—';
  const statusHtml = !m.has_synced
    ? '<span class="tone-stale"><strong>尚未同步</strong></span>'
    : status === 'over'
      ? `<span class="tone-red"><strong>已超额 +${escapeHtml(formatPoolPct(m.over_quota_pool_pct))}</strong></span>`
      : status === 'warning'
        ? `<span class="tone-amber"><strong>接近上限（剩 ${escapeHtml(remainUsd)}）</strong></span>`
        : `<span class="tone-green"><strong>正常（剩 ${escapeHtml(remainUsd)}）</strong></span>`;
  const callsStr = memberSummary
    ? `${formatExactNumber(memberSummary.calls)} 次 · 缓存 ${formatPct(memberSummary.cache_hit_pct ?? 0)}`
    : (m.has_synced ? '已同步' : '暂无记录');
  const costLabel = dualDiff ? '等效 / 预算' : '费用 / 预算';
  const costVal = `${dualDiff ? '等效 ' : ''}${formatUsd(usedQuotaUsd)} / ${formatUsdCap(m.allowance_usd)}${is5h ? '/5h' : ''}`;
  const rawRowHtml = dualDiff
    ? `<span class="alloc-detail-k">1× API 账面</span><span class="alloc-detail-v is-muted" title="按公开 API 1× 菜单价估算的账面费用">${escapeHtml(formatUsd(m.raw_api_cost_usd))}</span>`
    : '';

  return `
    <div class="alloc-detail-head">
      <div class="alloc-detail-ident">${dotHtml(color)}${memberNameHtml(m.display_name)}</div>
      <span class="share-pill">${escapeHtml(formatShares(m.quota_shares))} · ${escapeHtml(formatPct(m.allowance_pool_pct))}</span>
    </div>
    <div class="alloc-detail-kv">
      <span class="alloc-detail-k">占整池比例</span>
      <span class="alloc-detail-v">${escapeHtml(formatPoolPct(m.used_pool_pct))}</span>
      <span class="alloc-detail-k">${escapeHtml(costLabel)}</span>
      <span class="alloc-detail-v" title="${escapeHtml(dualDiff ? `配额等效 ${formatUsd(usedQuotaUsd)}（1× API 账面 ${formatUsd(m.raw_api_cost_usd)}）` : costVal)}">${escapeHtml(costVal)}</span>
      ${rawRowHtml}
      <span class="alloc-detail-k">个人额度进度</span>
      <span class="alloc-detail-v">${escapeHtml(formatPct(usedOfAllow))}</span>
      <span class="alloc-detail-k">调用 / 缓存</span>
      <span class="alloc-detail-v">${escapeHtml(callsStr)}</span>
    </div>
    <div class="alloc-detail-foot">
      <span class="alloc-detail-k">配额状态</span>
      ${statusHtml}
    </div>
  `;
}

function renderAllocPool(p, is5h, colorFor, memberById, range) {
  const poolKey = p.pool_key || 'other';
  const poolName = p.pool_family || POOL_LABELS[poolKey] || poolKey;
  const members = Array.isArray(p.members) ? p.members : [];
  const cap = Number(p.eq_full_usd);
  const src = p.capacity_source || 'default_baseline';
  const srcLabel = CAPACITY_SOURCE_LABELS[src] || '默认基准';
  const capTitleParts = [
    `5 小时满池 ${formatUsdCap(p.eq_full_5h_usd)}`,
    `周满池 ${formatUsdCap(p.eq_full_weekly_usd)}`,
  ];
  if (src === 'calibrated' && Number(p.auto_samples) > 0) capTitleParts.push(`${p.auto_samples} 个校准样本`);
  if (isPositiveMs(p.auto_observed_at_ms)) capTitleParts.push(`校准于 ${formatUtc8DateTime(p.auto_observed_at_ms)}`);

  const officialUsed = p.official_used_pct != null && Number.isFinite(Number(p.official_used_pct)) ? Number(p.official_used_pct) : null;
  const attributed = Number(p.attributed_used_pct) || 0;
  const isPartialRange = Boolean(p.is_partial_range)
    || (!state.cycleId && ['today', '7d', '30d'].includes(range) && officialUsed == null);
  const unattributed = !isPartialRange && p.unattributed_used_pct != null && Number.isFinite(Number(p.unattributed_used_pct))
    ? Math.max(0, Number(p.unattributed_used_pct))
    : 0;
  const effectiveUsed = officialUsed != null ? officialUsed : attributed;
  const remainingPct = Math.max(0, 100 - effectiveUsed);

  const totalQuotaUsd = members.reduce((acc, m) => acc + (Number(m.used_quota_usd ?? m.used_cost_usd) || 0), 0);
  const hasAnyRaw = members.some((m) => m.raw_api_cost_usd != null && Number.isFinite(Number(m.raw_api_cost_usd)));
  const totalRawUsd = hasAnyRaw
    ? members.reduce((acc, m) => acc + (Number(m.raw_api_cost_usd ?? m.used_cost_usd) || 0), 0)
    : null;
  const poolDualDiff = hasDualCostDiff(totalQuotaUsd, totalRawUsd);

  const activeWeights = (Array.isArray(p.model_weights) ? p.model_weights : []).filter((w) => {
    const mult = Number(w?.effective_multiplier);
    return Number.isFinite(mult) && Math.abs(mult - 1) >= 0.05;
  });
  const weightBadgesHtml = activeWeights.map((w) => {
    const label = String(w.model_label || w.series_key || '').trim() || '模型';
    const srcKey = w.source === 'manual_override' || w.source === 'calibrated' ? w.source : 'default';
    const meta = weightSourceMeta(srcKey);
    const tip = `${label} 扣额倍率 ${formatMultiplier(w.effective_multiplier)}（${meta.label} · ${formatWeightAutoText(w)}）`;
    return `<span class="weight-pill weight-${escapeHtml(srcKey)}" title="${escapeHtml(tip)}"><span class="weight-pill-name">${escapeHtml(label)}</span><strong>${escapeHtml(formatMultiplier(w.effective_multiplier))}</strong></span>`;
  }).join('');

  // Build counter-clockwise Donut segments (scaled cleanly if total > 100%)
  const cx = 72;
  const cy = 72;
  const r = 52;
  const patId = `donut-hatch-${escapeHtml(poolKey)}`;
  const rawSegs = [];
  for (const m of members) {
    const w = Number(m.used_pool_pct) || 0;
    const color = colorFor(m);
    const shortLbl = parseIdentity(m.display_name).local;
    const detailKey = `${poolKey}::${m.member_id}`;
    state.allocDetails.set(detailKey, {
      html: buildMemberDetailHtml(m, color, memberById.get(m.member_id), is5h),
      color,
      pctText: formatPoolPct(w),
      labelText: shortLbl.length > 10 ? `${shortLbl.slice(0, 9)}…` : shortLbl,
    });
    if (w > 0.05) rawSegs.push({ kind: 'member', id: m.member_id, w, color, label: shortLbl });
  }
  if (!isPartialRange && unattributed > 0.4) {
    const unattrUsd = Number.isFinite(cap) && cap > 0 ? formatUsdCap((cap * unattributed) / 100) : '—';
    const detailKey = `${poolKey}::__unattr`;
    state.allocDetails.set(detailKey, {
      html: `
        <div class="alloc-detail-head">
          <div class="alloc-detail-ident"><span class="hatch-swatch" aria-hidden="true"></span>待接入 / 未归因差额</div>
        </div>
        <div class="alloc-detail-kv">
          <span class="alloc-detail-k">占整池比例</span>
          <span class="alloc-detail-v">${escapeHtml(formatPoolPct(unattributed))}</span>
          <span class="alloc-detail-k">估算折合</span>
          <span class="alloc-detail-v">约 ${escapeHtml(unattrUsd)}</span>
        </div>
        <div class="alloc-detail-note">= 整池已用 ${escapeHtml(formatPoolPct(officialUsed))} − 已归因 ${escapeHtml(formatPoolPct(attributed))}。待其余成员接入回填后自动归零。</div>
      `,
      color: 'var(--status-stale)',
      pctText: formatPoolPct(unattributed),
      labelText: '待接入差额',
    });
    rawSegs.push({ kind: 'unattr', id: '__unattr', w: unattributed, color: `url(#${patId})`, label: '待接入差额' });
  }

  const usedSum = rawSegs.reduce((acc, s) => acc + s.w, 0);
  const scale = usedSum > 100 ? 100 / usedSum : 1;
  const donutRem = Math.max(0, 100 - usedSum * scale);
  if (!isPartialRange && donutRem > 0.2) {
    const remUsd = Number.isFinite(cap) && cap > 0 ? formatUsdCap((cap * remainingPct) / 100) : '—';
    const detailKey = `${poolKey}::__rem`;
    const isArchivedNoSnap = officialUsed == null && Boolean(state.cycleId);
    const remHead = isArchivedNoSnap ? '参考满池未占部分' : '整池剩余可用';
    const remNote = officialUsed != null
      ? '按共享池当前剩余快照实时计算。'
      : isArchivedNoSnap
        ? '已归档历史周期无实时官方快照，按已归因消耗占满池比例展示。'
        : '暂无实时快照，按已归因消耗估算。';
    state.allocDetails.set(detailKey, {
      html: `
        <div class="alloc-detail-head">
          <div class="alloc-detail-ident"><span class="dot" style="background: var(--status-green);" aria-hidden="true"></span>${escapeHtml(remHead)}</div>
        </div>
        <div class="alloc-detail-kv">
          <span class="alloc-detail-k">${isArchivedNoSnap ? '未占比例' : '剩余比例'}</span>
          <span class="alloc-detail-v tone-green">${escapeHtml(formatPoolPct(remainingPct))}</span>
          <span class="alloc-detail-k">约合容量</span>
          <span class="alloc-detail-v">约 ${escapeHtml(remUsd)}</span>
        </div>
        <div class="alloc-detail-note">${escapeHtml(remNote)}</div>
      `,
      color: 'var(--status-green)',
      pctText: formatPoolPct(remainingPct),
      labelText: isArchivedNoSnap ? '未占部分' : '池子剩余',
    });
    rawSegs.push({ kind: 'rem', id: '__rem', w: donutRem, color: 'var(--track)', label: isArchivedNoSnap ? '未占部分' : '池子剩余' });
  }

  let cursor = 0;
  const slicesHtml = rawSegs.map((seg) => {
    const span = seg.kind === 'rem' ? seg.w : seg.w * scale;
    const d = donutArcCcw(cx, cy, r, cursor, cursor + span);
    cursor += span;
    if (!d) return '';
    return `<path class="donut-slice" tabindex="0" role="button"
      aria-label="${escapeHtml(`${seg.label} ${formatPoolPct(seg.w)}`)}"
      data-pool="${escapeHtml(poolKey)}" data-kind="${escapeHtml(seg.kind)}" data-slice-id="${escapeHtml(seg.id)}"
      d="${d}" fill="none" stroke="${escapeHtml(seg.color)}" stroke-width="14" />`;
  }).join('');

  const defaultCenterVal = officialUsed != null
    ? formatPoolPct(officialUsed)
    : isPartialRange
      ? formatUsdCap(totalQuotaUsd)
      : formatPoolPct(attributed);
  const defaultCenterLbl = officialUsed != null
    ? '整池已用'
    : isPartialRange
      ? '时段等效'
      : state.cycleId
        ? '已归因汇总'
        : '已归因估算';

  const officialHeaderHtml = officialUsed != null
    ? `<span class="alloc-official">整池已用 <strong class="tnum">${escapeHtml(formatPoolPct(officialUsed))}</strong></span>`
    : isPartialRange
      ? '<span class="alloc-official is-partial" title="官方配额仅按整周或 5 小时窗口统计，局部时段不对照官方总池剩余">局部时段（无官方总池对照）</span>'
      : state.cycleId
        ? `<span class="alloc-official">历史周期 · 已归因 <strong class="tnum">${escapeHtml(formatPoolPct(attributed))}</strong></span>`
        : '<span class="alloc-official">整池快照待上报</span>';

  const infoGridHtml = isPartialRange
    ? `
      <div class="alloc-stat-box">
        <span class="alloc-stat-lbl">时段等效已用</span>
        <span class="alloc-stat-val">${escapeHtml(formatUsd(totalQuotaUsd))}</span>
        ${poolDualDiff ? `<span class="alloc-stat-sub" title="按公开 API 1× 单价估算的账面合计">账面 ${escapeHtml(formatUsd(totalRawUsd))}</span>` : ''}
      </div>
      <div class="alloc-stat-box">
        <span class="alloc-stat-lbl">折合周满池</span>
        <span class="alloc-stat-val">${escapeHtml(formatPoolPct(attributed))}</span>
      </div>
      <div class="alloc-stat-box">
        <span class="alloc-stat-lbl">官方总池对照</span>
        <span class="alloc-stat-val is-note" title="官方配额仅提供整周与 5 小时窗口，局部时段不做跨口径对比">局部时段无对照</span>
      </div>
      <div class="alloc-stat-box">
        <span class="alloc-stat-lbl">参考周满池</span>
        <span class="alloc-stat-val">${escapeHtml(formatUsdCap(cap))}</span>
      </div>
    `
    : officialUsed == null
      ? `
        <div class="alloc-stat-box">
          <span class="alloc-stat-lbl">已归因消耗</span>
          <span class="alloc-stat-val">${escapeHtml(formatPoolPct(attributed))}</span>
          ${poolDualDiff ? `<span class="alloc-stat-sub" title="配额等效 ${escapeHtml(formatUsd(totalQuotaUsd))}（账面 ${escapeHtml(formatUsd(totalRawUsd))}）">等效 ${escapeHtml(formatUsdCap(totalQuotaUsd))} · 账面 ${escapeHtml(formatUsdCap(totalRawUsd))}</span>` : ''}
        </div>
        <div class="alloc-stat-box">
          <span class="alloc-stat-lbl">待接入差额</span>
          <span class="alloc-stat-val is-note">${escapeHtml(state.cycleId ? '历史无快照' : '待快照同步')}</span>
        </div>
        <div class="alloc-stat-box">
          <span class="alloc-stat-lbl">池子剩余</span>
          <span class="alloc-stat-val is-note">${escapeHtml(state.cycleId ? '周期已结束' : '待快照同步')}</span>
        </div>
        <div class="alloc-stat-box">
          <span class="alloc-stat-lbl">等效满池</span>
          <span class="alloc-stat-val">${escapeHtml(formatUsdCap(cap))}</span>
        </div>
      `
      : `
        <div class="alloc-stat-box">
          <span class="alloc-stat-lbl">已归因消耗</span>
          <span class="alloc-stat-val">${escapeHtml(formatPoolPct(attributed))}</span>
          ${poolDualDiff ? `<span class="alloc-stat-sub" title="配额等效 ${escapeHtml(formatUsd(totalQuotaUsd))}（账面 ${escapeHtml(formatUsd(totalRawUsd))}）">等效 ${escapeHtml(formatUsdCap(totalQuotaUsd))} · 账面 ${escapeHtml(formatUsdCap(totalRawUsd))}</span>` : ''}
        </div>
        <div class="alloc-stat-box">
          <span class="alloc-stat-lbl">待接入差额</span>
          <span class="alloc-stat-val">${escapeHtml(formatPoolPct(unattributed))}</span>
        </div>
        <div class="alloc-stat-box">
          <span class="alloc-stat-lbl">池子剩余</span>
          <span class="alloc-stat-val tone-green">${escapeHtml(formatPoolPct(remainingPct))}</span>
        </div>
        <div class="alloc-stat-box">
          <span class="alloc-stat-lbl">等效满池</span>
          <span class="alloc-stat-val">${escapeHtml(formatUsdCap(cap))}</span>
        </div>
      `;

  const bulletRows = members.length ? members.map((m) => {
    const color = colorFor(m);
    const status = m.status === 'over' || m.status === 'warning' ? m.status : 'ok';
    const tone = ALLOC_STATUS_TONE[status];
    const usedOfAllow = Number(m.used_of_allowance_pct) || 0;
    const usedQuotaUsd = m.used_quota_usd ?? m.used_cost_usd;
    const dualDiff = hasDualCostDiff(usedQuotaUsd, m.raw_api_cost_usd);
    const barW = Math.min(100, (usedOfAllow / BULLET_MAX_SCALE) * 100);
    const barCls = status === 'over' ? ' is-over' : status === 'warning' ? ' is-warning' : '';
    const pillCls = !m.has_synced ? 'tone-stale' : `tone-${tone}`;
    const pillText = m.active === false
      ? '已停用'
      : !m.has_synced
        ? '未同步'
        : status === 'over'
          ? `${Math.round(usedOfAllow)}% 超额`
          : status === 'warning'
            ? `${formatPct(usedOfAllow)} 预警`
            : formatPct(usedOfAllow);
    const ariaLabel = `${parseIdentity(m.display_name).full} 个人配额已用 ${formatPct(usedOfAllow)}`;
    const usdHtml = dualDiff
      ? `<span class="bullet-usd" title="${escapeHtml(`配额等效 ${formatUsd(usedQuotaUsd)}（1× API 账面 ${formatUsd(m.raw_api_cost_usd)}） / 预算 ${formatUsdCap(m.allowance_usd)}`)}">等效 ${escapeHtml(formatUsdCap(usedQuotaUsd))}<span class="bullet-raw">（账面 ${escapeHtml(formatUsdCap(m.raw_api_cost_usd))}）</span> / ${escapeHtml(formatUsdCap(m.allowance_usd))}</span>`
      : `<span class="bullet-usd">${escapeHtml(formatUsd(usedQuotaUsd))} / ${escapeHtml(formatUsdCap(m.allowance_usd))}</span>`;

    return `
      <div class="bullet-row is-${status}" tabindex="0" data-pool="${escapeHtml(poolKey)}" data-member="${escapeHtml(m.member_id)}">
        <div class="bullet-row-top">
          <div class="bullet-ident">
            ${dotHtml(color)}
            ${memberNameHtml(m.display_name)}
            <span class="share-pill" title="配额份额 ${escapeHtml(formatShares(m.quota_shares))} · 满池上限 ${escapeHtml(formatPct(m.allowance_pool_pct))}">${escapeHtml(formatShares(m.quota_shares))}·${escapeHtml(formatPct(m.allowance_pool_pct))}</span>
          </div>
          <div class="bullet-meta">
            ${usdHtml}
            <span class="bullet-pill ${pillCls}">${escapeHtml(pillText)}</span>
          </div>
        </div>
        <div class="bullet-track" role="progressbar" aria-valuenow="${Math.min(BULLET_MAX_SCALE, usedOfAllow).toFixed(1)}" aria-valuemin="0" aria-valuemax="${BULLET_MAX_SCALE}" aria-label="${escapeHtml(ariaLabel)}">
          <div class="bullet-zone-safe" aria-hidden="true"></div>
          <div class="bullet-zone-over" aria-hidden="true"></div>
          <div class="bullet-bar${barCls}" style="width: ${Math.max(usedOfAllow > 0 ? 1.5 : 0, barW).toFixed(2)}%; --c: ${escapeHtml(color)};"></div>
          <span class="bullet-line-80" aria-hidden="true"></span>
          <span class="bullet-line-100" aria-hidden="true"></span>
        </div>
      </div>
    `;
  }).join('') : '<div class="empty-state">还没有活跃成员。</div>';

  return `
    <div class="alloc-pool pool-${escapeHtml(poolKey)}" data-pool-card="${escapeHtml(poolKey)}">
      <div class="alloc-head">
        <div class="alloc-head-main">
          <span class="pool-mark pool-mark-sm" aria-hidden="true">${escapeHtml(POOL_MARKS[poolKey] || '·')}</span>
          <h3 class="alloc-pool-name">${escapeHtml(poolName)}</h3>
          <span class="cap-pill cap-${escapeHtml(src)}" title="${escapeHtml(capTitleParts.join(' · '))}">满池 <strong>${escapeHtml(formatUsdCap(cap))}</strong>${is5h ? '/5h' : '/周'} · ${escapeHtml(srcLabel)}</span>
          ${weightBadgesHtml}
        </div>
        ${officialHeaderHtml}
      </div>

      <div class="alloc-visual-row">
        <div class="donut-wrap">
          <svg width="144" height="144" viewBox="0 0 144 144" class="donut-svg" data-pool="${escapeHtml(poolKey)}" data-default-val="${escapeHtml(defaultCenterVal)}" data-default-lbl="${escapeHtml(defaultCenterLbl)}">
            <defs>
              <pattern id="${patId}" width="6" height="6" patternTransform="rotate(45)" patternUnits="userSpaceOnUse">
                <rect width="6" height="6" fill="var(--status-stale-bg)" />
                <line x1="0" y1="0" x2="0" y2="6" stroke="var(--status-stale)" stroke-opacity="0.7" stroke-width="2" />
              </pattern>
            </defs>
            <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="var(--track)" stroke-width="14" />
            ${slicesHtml}
            <text class="donut-center-val" x="${cx}" y="${cy - 2}" text-anchor="middle">${escapeHtml(defaultCenterVal)}</text>
            <text class="donut-center-lbl" x="${cx}" y="${cy + 16}" text-anchor="middle">${escapeHtml(defaultCenterLbl)}</text>
          </svg>
          <span class="donut-hint">悬停分段 · 右侧显明细</span>
        </div>

        <div class="alloc-info-slot">
          <div class="alloc-info-grid" data-info-default>
            ${infoGridHtml}
          </div>
          <div class="alloc-detail-card hidden" data-info-detail></div>
        </div>
      </div>

      <div class="bullet-section">
        <div class="bullet-header">
          <span>个人配额子弹图（归一化刻度 · 悬停与甜甜圈联动）</span>
          <span class="bullet-legend">
            <span class="bullet-legend-item"><span class="bullet-dot-warn" aria-hidden="true"></span>80% 预警</span>
            <span class="bullet-legend-item"><span class="bullet-dot-red" aria-hidden="true"></span>100% 红线</span>
          </span>
        </div>
        <div class="bullet-rows">${bulletRows}</div>
        <div class="bullet-axis" aria-hidden="true">
          <span class="bullet-axis-0">0%</span>
          <span class="bullet-axis-80">80%</span>
          <span class="bullet-axis-100">100% 上限</span>
          <span class="bullet-axis-150">150%</span>
        </div>
      </div>
    </div>
  `;
}

function renderAllocation(data) {
  const host = $('allocation-body');
  state.allocDetails = new Map();
  const qa = data.quota_allocation;
  $('allocation-title').textContent = allocationTitleText(qa);

  if (!qa || !Array.isArray(qa.pools) || qa.pools.length === 0) {
    $('allocation-window-badge').textContent = '周额度';
    $('allocation-shares-badge').textContent = '';
    $('allocation-shares-badge').classList.add('hidden');
    host.classList.add('is-single');
    host.innerHTML = `
      <div class="empty-state">
        <strong>暂无配额分配数据</strong>
        服务端尚未返回 quota_allocation（需要 v1.1+ 后端），或还没有活跃成员。
      </div>
    `;
    return;
  }

  const is5h = qa.window === '5h';
  const range = qa.range || state.range;
  const hasPartial = qa.pools.some((p) => p.is_partial_range)
    || (!state.cycleId && ['today', '7d', '30d'].includes(range) && qa.pools.every((p) => p.official_used_pct == null));
  if (hasPartial) {
    const rangeLbl = { today: '今天', '7d': '近 7 天', '30d': '近 30 天' }[range] || '局部时段';
    $('allocation-window-badge').textContent = `${rangeLbl} · 局部时段`;
    $('allocation-subtitle').textContent = '局部时间段用量统计（以周满池为参考刻度，不与官方总池剩余直接对照）· 悬停甜甜圈或成员行查看明细';
  } else {
    $('allocation-window-badge').textContent = is5h ? '5 小时窗口' : '周额度';
    $('allocation-subtitle').textContent = `按配额份额划分${is5h ? ' 5 小时' : '周'}满池额度 · 悬停甜甜圈分段或下方成员行查看实时明细`;
  }
  const sharesBadge = $('allocation-shares-badge');
  sharesBadge.textContent = `总份额 ${formatShares(qa.total_shares)}`;
  sharesBadge.classList.toggle('hidden', !Number.isFinite(Number(qa.total_shares)));

  const members = Array.isArray(data.members) ? data.members : [];
  const memberById = new Map(members.map((m) => [m.member_id, m]));
  const colorById = new Map(members.map((m, i) => [m.member_id, getMemberColor(m, i)]));
  const colorFor = (m) => colorById.get(m.member_id) || safeColor(m.avatar_color, FALLBACK_COLORS[colorById.size % FALLBACK_COLORS.length]);

  host.classList.toggle('is-single', qa.pools.length <= 1);
  host.innerHTML = qa.pools.map((p) => renderAllocPool(p, is5h, colorFor, memberById, range)).join('');
}

function activatePoolDetail(card, sliceId) {
  if (!card) return;
  const poolKey = card.dataset.poolCard;
  const svg = card.querySelector('.donut-svg');
  const valEl = svg?.querySelector('.donut-center-val');
  const lblEl = svg?.querySelector('.donut-center-lbl');
  const slices = card.querySelectorAll('.donut-slice');
  const rows = card.querySelectorAll('.bullet-row');
  const infoDefault = card.querySelector('[data-info-default]');
  const infoDetail = card.querySelector('[data-info-detail]');
  const detail = state.allocDetails.get(`${poolKey}::${sliceId}`);

  const matchedSlice = svg?.querySelector(`.donut-slice[data-slice-id="${CSS.escape(sliceId)}"]`) || null;
  if (svg && matchedSlice) {
    svg.classList.add('has-hover');
    slices.forEach((s) => s.classList.toggle('is-active', s === matchedSlice));
  } else if (svg) {
    svg.classList.remove('has-hover');
    slices.forEach((s) => s.classList.remove('is-active'));
  }

  rows.forEach((row) => row.classList.toggle('is-active', row.dataset.member === sliceId));

  if (detail) {
    if (valEl) {
      valEl.textContent = detail.pctText;
      valEl.style.fill = detail.color;
    }
    if (lblEl) lblEl.textContent = detail.labelText;
    if (infoDefault && infoDetail) {
      infoDetail.innerHTML = detail.html; // pre-escaped at render time
      infoDetail.style.borderColor = detail.color;
      infoDefault.classList.add('hidden');
      infoDetail.classList.remove('hidden');
    }
  }
}

function clearPoolDetail(card) {
  if (!card) return;
  const svg = card.querySelector('.donut-svg');
  const valEl = svg?.querySelector('.donut-center-val');
  const lblEl = svg?.querySelector('.donut-center-lbl');
  const infoDefault = card.querySelector('[data-info-default]');
  const infoDetail = card.querySelector('[data-info-detail]');

  if (svg) {
    svg.classList.remove('has-hover');
    svg.querySelectorAll('.donut-slice').forEach((s) => s.classList.remove('is-active'));
    if (valEl) {
      valEl.textContent = svg.dataset.defaultVal || '';
      valEl.style.fill = '';
    }
    if (lblEl) lblEl.textContent = svg.dataset.defaultLbl || '整池已用';
  }
  card.querySelectorAll('.bullet-row').forEach((r) => r.classList.remove('is-active'));
  if (infoDefault && infoDetail) {
    infoDetail.classList.add('hidden');
    infoDefault.classList.remove('hidden');
  }
}

function bindAllocationInteractions() {
  const host = $('allocation-body');

  host.addEventListener('pointerover', (ev) => {
    if (ev.pointerType === 'touch') return;
    const target = ev.target instanceof Element ? ev.target : null;
    if (!target) return;
    const slice = target.closest('.donut-slice');
    if (slice) {
      activatePoolDetail(slice.closest('[data-pool-card]'), slice.dataset.sliceId);
      return;
    }
    const row = target.closest('.bullet-row');
    if (row) {
      activatePoolDetail(row.closest('[data-pool-card]'), row.dataset.member);
    }
  });

  host.addEventListener('pointerout', (ev) => {
    if (ev.pointerType === 'touch') return;
    const target = ev.target instanceof Element ? ev.target : null;
    const related = ev.relatedTarget instanceof Element ? ev.relatedTarget : null;
    const fromCard = target?.closest('[data-pool-card]');
    if (!fromCard) return;
    if (related && (related.closest('.donut-slice') || related.closest('.bullet-row'))) return;
    clearPoolDetail(fromCard);
  });

  host.addEventListener('focusin', (ev) => {
    const target = ev.target instanceof Element ? ev.target : null;
    const slice = target?.closest('.donut-slice');
    if (slice) {
      activatePoolDetail(slice.closest('[data-pool-card]'), slice.dataset.sliceId);
      return;
    }
    const row = target?.closest('.bullet-row');
    if (row) {
      activatePoolDetail(row.closest('[data-pool-card]'), row.dataset.member);
    }
  });

  host.addEventListener('focusout', (ev) => {
    const target = ev.target instanceof Element ? ev.target : null;
    const related = ev.relatedTarget instanceof Element ? ev.relatedTarget : null;
    const fromCard = target?.closest('[data-pool-card]');
    if (!fromCard) return;
    if (related && fromCard.contains(related) && (related.closest('.donut-slice') || related.closest('.bullet-row'))) return;
    clearPoolDetail(fromCard);
  });

  // Tap/click toggle for touch devices
  host.addEventListener('click', (ev) => {
    const target = ev.target instanceof Element ? ev.target : null;
    const slice = target?.closest('.donut-slice');
    const row = target?.closest('.bullet-row');
    const trigger = slice || row;
    if (!trigger) return;
    const card = trigger.closest('[data-pool-card]');
    const id = slice ? slice.dataset.sliceId : row.dataset.member;
    const isAlreadyActive = trigger.classList.contains('is-active');
    if (isAlreadyActive && ev.pointerType !== 'mouse') {
      clearPoolDetail(card);
    } else {
      activatePoolDetail(card, id);
    }
  });

  document.addEventListener('click', (ev) => {
    if (!(ev.target instanceof Element) || !ev.target.closest('#allocation-body')) {
      host.querySelectorAll('[data-pool-card]').forEach((c) => clearPoolDetail(c));
    }
  });
}


/* ---------- Models table (sortable) ---------- */

function modelSortValue(m, key) {
  if (key === 'model') return String(m.model_short || m.model_id || '').toLowerCase();
  if (key === 'pool') return POOL_ORDER[m.pool_key] ?? 9;
  return Number(m[key]) || 0;
}

function syncModelsSortHeaders() {
  const { key, dir } = state.modelsSort;
  document.querySelectorAll('#models-table thead th').forEach((th) => {
    const btn = th.querySelector('.th-sort');
    const isActive = btn && btn.dataset.sort === key;
    th.setAttribute('aria-sort', isActive ? (dir === 'asc' ? 'ascending' : 'descending') : 'none');
  });
}

function renderModelsTable(data) {
  const models = Array.isArray(data.models) ? [...data.models] : [];
  $('models-count-badge').textContent = `${models.length} 个模型`;
  const tbody = $('models-tbody');
  syncModelsSortHeaders();

  if (models.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" class="table-empty">当前筛选条件下暂无模型调用记录</td></tr>';
    return;
  }

  const { key, dir } = state.modelsSort;
  const mul = dir === 'asc' ? 1 : -1;
  models.sort((a, b) => {
    const va = modelSortValue(a, key);
    const vb = modelSortValue(b, key);
    if (va < vb) return -1 * mul;
    if (va > vb) return 1 * mul;
    return (Number(b.cost_usd) || 0) - (Number(a.cost_usd) || 0);
  });

  const memberColors = new Map((data.members || []).map((m, i) => [m.member_id, getMemberColor(m, i)]));

  tbody.innerHTML = models.map((m) => {
    const poolKey = m.pool_key || 'other';
    const poolLabel = POOL_LABELS[poolKey] || poolKey;
    const thinkNote = Number(m.thinking_tokens) > 0
      ? `<span class="sub-num">含思考 ${escapeHtml(formatCompactTokens(m.thinking_tokens))}</span>`
      : '';
    const topMember = m.top_member_name
      ? `<span class="sub-member">${dotHtml(memberColors.get(m.top_member_id) || '#64748b')}${memberNameHtml(m.top_member_name, { compact: true })}</span>`
      : '';
    const qMul = m.quota_multiplier != null && Number.isFinite(Number(m.quota_multiplier))
      ? Number(m.quota_multiplier)
      : null;
    const hasNonUnitMul = qMul != null && Math.abs(qMul - 1) >= 0.05;
    const multBadge = hasNonUnitMul
      ? `<span class="badge badge-mult" title="该模型配额扣点约为公开 API 单价的 ${escapeHtml(formatMultiplier(qMul))}">${escapeHtml(formatMultiplier(qMul))} 配额</span>`
      : '';
    const qCost = m.quota_cost_usd != null && Number.isFinite(Number(m.quota_cost_usd))
      ? Number(m.quota_cost_usd)
      : null;
    const hasDualCost = hasDualCostDiff(qCost, m.cost_usd);
    const costTitle = hasDualCost
      ? `1× API 账面 ${formatUsd(m.cost_usd)} · 配额等效 ${formatUsd(qCost)}${hasNonUnitMul ? `（${formatMultiplier(qMul)} 倍率）` : ''}`
      : '';
    const quotaCostSub = hasDualCost
      ? `<span class="sub-num sub-quota" title="按当前模型扣额倍率折算的配额等效费用">等效 ${escapeHtml(formatUsd(qCost))}</span>`
      : '';

    return `
      <tr>
        <td class="col-model">
          <div class="model-primary-row">
            <span class="model-primary" title="${escapeHtml(m.model_short || m.model_id)}">${escapeHtml(m.model_short || m.model_id)}</span>
            ${multBadge}
          </div>
          <div class="model-secondary" title="${escapeHtml(m.model_id)}">${escapeHtml(m.model_id)}</div>
          ${tokenBarHtml(m.input_tokens, m.cache_read_tokens, m.output_tokens, 'tok-bar-sm')}
        </td>
        <td class="td-pool">
          <span class="badge badge-pool-${escapeHtml(poolKey)}">${escapeHtml(poolLabel)}</span>
          ${topMember}
        </td>
        <td class="num">${escapeHtml(formatExactNumber(m.calls))}</td>
        <td class="num" title="${escapeHtml(formatExactNumber(m.input_tokens))}">${escapeHtml(formatCompactTokens(m.input_tokens))}</td>
        <td class="num" title="${escapeHtml(formatExactNumber(m.cache_read_tokens))}">${escapeHtml(formatCompactTokens(m.cache_read_tokens))}</td>
        <td class="num" title="${escapeHtml(formatExactNumber(m.output_tokens))}">
          ${escapeHtml(formatCompactTokens(m.output_tokens))}
          ${thinkNote}
        </td>
        <td class="num td-cost"${costTitle ? ` title="${escapeHtml(costTitle)}"` : ''}>
          <strong>${escapeHtml(formatUsd(m.cost_usd))}</strong>
          ${quotaCostSub}
          <span class="sub-num">${escapeHtml(formatPct(m.cost_share_pct ?? 0))}</span>
        </td>
      </tr>
    `;
  }).join('');
}

function renderDevicesPanel(data) {
  const devices = Array.isArray(data.devices) ? data.devices : [];
  const members = Array.isArray(data.members) ? data.members : [];
  const colorMap = new Map(members.map((m, i) => [m.member_id, getMemberColor(m, i)]));

  $('devices-count-badge').textContent = `${devices.length} 台设备`;
  const host = $('devices-list');

  if (devices.length === 0) {
    host.innerHTML = `
      <div class="empty-state">
        <strong>还没有设备上线</strong>
        请成员在自己的电脑上运行对应平台的安装脚本，或在 Google Colab 中运行同步脚本。
      </div>
    `;
    return;
  }

  // Freshest first
  const sorted = [...devices].sort((a, b) => (Number(b.last_seen_at) || 0) - (Number(a.last_seen_at) || 0));
  const latestVer = typeof data.meta?.latest_collector_version === 'string'
    ? data.meta.latest_collector_version.trim().replace(/^v/i, '')
    : '';
  const releaseUrl = safeHttpsUrl(data.meta?.release_download_url);

  host.innerHTML = sorted.map((d) => {
    const color = colorMap.get(d.member_id) || '#3b82f6';
    const osLabel = OS_LABELS[d.os] || d.os || '未知系统';
    const statusInfo = SYNC_STATUS_META[d.last_sync_status] || { label: d.last_sync_status || '未知', cls: 'badge-neutral' };

    const ageMs = Number.isFinite(d.last_seen_at) ? (getServerNowMs() - d.last_seen_at) : Infinity;
    const dotCls = ageMs <= 1_800_000 ? 'live' : ageMs <= QUOTA_STALE_MS ? 'amber' : 'stale';
    const dotTitle = ageMs <= 1_800_000 ? '30 分钟内活跃' : ageMs <= QUOTA_STALE_MS ? '6 小时内活跃' : '超过 6 小时未上报';

    const ephemeralTag = d.is_ephemeral
      ? `<span class="badge badge-accent">Colab 临时容器 · ${escapeHtml(d.ephemeral_session_count || 1)} 次会话</span>`
      : '';
    const modeTag = d.account_mode === 'assumed_single_account'
      ? '<span class="badge badge-amber">单账号回退</span>'
      : '<span class="badge badge-neutral">账号白名单校验</span>';
    const cmpVer = latestVer && d.collector_version ? compareSemver(d.collector_version, latestVer) : null;
    let updateTag = '';
    if (cmpVer !== null && cmpVer < 0) {
      const tip = releaseUrl
        ? `当前 v${d.collector_version}，最新 v${latestVer}；点击前往发布页，或直接运行「Windows一键更新.bat」升级`
        : `当前 v${d.collector_version}，最新 v${latestVer}；请运行「Windows一键更新.bat」或 scripts/update-unix.sh 升级`;
      updateTag = releaseUrl
        ? `<a class="badge badge-amber badge-update" href="${escapeHtml(releaseUrl)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(tip)}">⬆️ 有新版 v${escapeHtml(latestVer)}</a>`
        : `<span class="badge badge-amber badge-update" title="${escapeHtml(tip)}">⬆️ 有新版 v${escapeHtml(latestVer)}</span>`;
    }
    const verText = [
      d.collector_version ? `采集器 v${d.collector_version}` : null,
      d.usage_monitor_version ? `UM v${d.usage_monitor_version}` : null,
    ].filter(Boolean).join(' · ');
    const label = d.device_label || d.device_id;

    return `
      <div class="device-row">
        <div class="device-top">
          <div class="device-title-wrap">
            <span class="fresh-dot ${dotCls}" title="${escapeHtml(dotTitle)}"></span>
            <div class="device-title-text">
              <span class="device-label" title="${escapeHtml(label)}">${escapeHtml(label)}</span>
              <span class="device-member">${dotHtml(color)}${memberNameHtml(d.display_name || d.member_id, { compact: true })}</span>
            </div>
          </div>
          <span class="badge ${statusInfo.cls}">${escapeHtml(statusInfo.label)}</span>
        </div>

        <div class="device-tags">
          <span class="badge badge-neutral">${escapeHtml(osLabel)}</span>
          ${ephemeralTag}
          ${modeTag}
          ${updateTag}
        </div>

        <div class="device-meta">
          <span>最近上报 <span data-rel-ms="${escapeHtml(d.last_seen_at)}">${escapeHtml(formatRelativeTime(d.last_seen_at))}</span> · ${escapeHtml(formatUtc8DateTime(d.last_seen_at))}</span>
          ${verText ? `<span class="mono">${escapeHtml(verText)}</span>` : ''}
        </div>

        ${d.last_sync_note ? `<div class="device-note">${escapeHtml(d.last_sync_note)}</div>` : ''}
      </div>
    `;
  }).join('');
}

/* ============================================================================
 * Live Countdowns & Auto Refresh
 * ============================================================================ */

function tickCountdowns() {
  document.querySelectorAll('[data-reset-ms]').forEach((el) => {
    const ms = Number(el.dataset.resetMs);
    if (isPositiveMs(ms)) {
      el.textContent = formatCountdown(ms);
    }
  });
  document.querySelectorAll('[data-rel-ms]').forEach((el) => {
    const ms = Number(el.dataset.relMs);
    if (isPositiveMs(ms)) {
      const txt = formatRelativeTime(ms);
      if (el.textContent !== txt) el.textContent = txt;
    }
  });
}

function startTimers() {
  stopTimers();
  state.countdownTimer = window.setInterval(tickCountdowns, 1000);
  state.autoRefreshTimer = window.setInterval(() => {
    if (document.visibilityState === 'visible' && state.authenticated && !state.loading) {
      fetchDashboardSummary({ silent: true });
    }
  }, AUTO_REFRESH_MS);
}

function stopTimers() {
  if (state.countdownTimer) {
    clearInterval(state.countdownTimer);
    state.countdownTimer = null;
  }
  if (state.autoRefreshTimer) {
    clearInterval(state.autoRefreshTimer);
    state.autoRefreshTimer = null;
  }
}

/* ============================================================================
 * Modal infrastructure (stack, focus trap, focus return)
 * ============================================================================ */

function isModalOpen(id) {
  return id ? state.modalStack.some((m) => m.id === id) : state.modalStack.length > 0;
}

function topModalId() {
  return state.modalStack.length ? state.modalStack[state.modalStack.length - 1].id : null;
}

function getModalFocusables(id) {
  const card = $(id)?.querySelector('.modal-card');
  if (!card) return [];
  return Array.from(card.querySelectorAll('button, select, input, textarea, a[href], [tabindex]:not([tabindex="-1"])'))
    .filter((el) => !el.disabled && el.tabIndex !== -1 && el.offsetParent !== null);
}

function openModal(id, { focusEl = null, returnFocus = null } = {}) {
  if (isModalOpen(id)) return;
  const ret = returnFocus || (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  state.modalStack.push({ id, returnFocus: ret });
  $(id).classList.remove('hidden');
  document.body.classList.add('modal-open');
  const target = focusEl || getModalFocusables(id)[0];
  target?.focus({ preventScroll: true });
}

function onModalClosed(id) {
  if (id === 'reset-modal-backdrop') disarmUndo();
  if (id === 'admin-modal-backdrop') {
    clearSecretPanel();
    disarmRotate();
  }
}

function closeModal(id, { restoreFocus = true } = {}) {
  const idx = state.modalStack.findIndex((m) => m.id === id);
  if (idx < 0) return;
  const [entry] = state.modalStack.splice(idx, 1);
  $(id).classList.add('hidden');
  if (!state.modalStack.length) document.body.classList.remove('modal-open');
  onModalClosed(id);
  const ret = entry.returnFocus;
  if (restoreFocus && ret && document.contains(ret) && ret.offsetParent !== null) ret.focus({ preventScroll: true });
}

function closeAllModals() {
  [...state.modalStack].reverse().forEach((m) => closeModal(m.id, { restoreFocus: false }));
}

function handleModalKeydown(ev) {
  const id = topModalId();
  if (!id) return;
  if (ev.key === 'Escape') {
    ev.preventDefault();
    closeModal(id);
    return;
  }
  if (ev.key !== 'Tab') return;
  const items = getModalFocusables(id);
  if (items.length === 0) return;
  const first = items[0];
  const last = items[items.length - 1];
  const card = $(id).querySelector('.modal-card');
  if (!card.contains(document.activeElement)) {
    ev.preventDefault();
    first.focus();
  } else if (ev.shiftKey && document.activeElement === first) {
    ev.preventDefault();
    last.focus();
  } else if (!ev.shiftKey && document.activeElement === last) {
    ev.preventDefault();
    first.focus();
  }
}

/* ============================================================================
 * Manual Cycle Reset & Undo Modal (admin only)
 * ============================================================================ */

function openResetModal({ returnFocus = null } = {}) {
  if (!isAdmin()) return;
  $('reset-form-error').classList.add('hidden');
  $('reset-time-input').value = '';
  $('reset-time-input').max = toUtc8InputValue(getServerNowMs() + 300_000);
  $('reset-note-input').value = '';
  disarmUndo();

  const memberRow = $('reset-member-row');
  const memberSelect = $('reset-member-select');
  const members = state.summary?.members || [];

  if (state.poolMode === 'per_member') {
    memberRow.classList.remove('hidden');
    memberSelect.innerHTML = members.map((m) => {
      const name = String(m.display_name ?? '');
      const label = name === m.member_id ? name : `${name}（${m.member_id}）`;
      return `<option value="${escapeHtml(m.member_id)}">${escapeHtml(label)}</option>`;
    }).join('');
  } else {
    memberRow.classList.add('hidden');
  }

  updateUndoStatusHint();
  openModal('reset-modal-backdrop', { focusEl: $('reset-scope-select'), returnFocus });
}

function closeResetModal() {
  closeModal('reset-modal-backdrop');
}

function updateUndoStatusHint() {
  const poolKey = $('undo-pool-select').value;
  const active = state.summary?.active_cycles?.[poolKey];
  const hintEl = $('undo-cycle-status');
  const btn = $('undo-cycle-btn');
  disarmUndo();

  if (state.poolMode === 'per_member') {
    const sel = $('reset-member-select');
    const memberText = sel?.selectedOptions?.[0]?.textContent || '所选成员';
    hintEl.textContent = `按成员模式：将撤销「${memberText}」在 ${POOL_LABELS[poolKey] || poolKey} 的最新一轮重置。`;
    btn.disabled = false;
    return;
  }

  if (!active) {
    hintEl.textContent = '暂未查询到这个额度池的当前周期。';
    btn.disabled = true;
    return;
  }

  const reason = OPEN_REASON_LABELS[active.open_reason] || active.open_reason;
  if (Number(active.cycle_number) <= 1) {
    hintEl.textContent = `当前是周期 #1（${reason}，起点 ${formatUtc8DateTime(active.cycle_start_ms)}），首个周期无法撤销。`;
    btn.disabled = true;
  } else {
    hintEl.textContent = `当前是周期 #${active.cycle_number}（${reason}，起点 ${formatUtc8DateTime(active.cycle_start_ms)}），撤销后将恢复上一轮周期。`;
    btn.disabled = false;
  }
}

async function handleManualResetSubmit(ev) {
  ev.preventDefault();
  const errEl = $('reset-form-error');
  errEl.classList.add('hidden');

  const scopeVal = $('reset-scope-select').value;
  const scope = scopeVal === 'all_pools' ? 'all_pools' : 'pool';
  const poolKey = scopeVal === 'all_pools' ? null : scopeVal;
  const memberId = state.poolMode === 'per_member' ? ($('reset-member-select').value || null) : null;
  const note = $('reset-note-input').value.trim() || null;
  const rawTime = $('reset-time-input').value.trim();

  const body = {
    scope,
    pool_key: poolKey,
    pool_mode: state.poolMode,
    member_id: memberId,
    note,
  };

  if (rawTime) {
    // Interpret datetime-local explicitly in Asia/Shanghai (+08:00)
    const normalized = rawTime.length === 16 ? `${rawTime}:00` : rawTime;
    const parsedMs = Date.parse(`${normalized}+08:00`);
    if (!Number.isFinite(parsedMs)) {
      errEl.textContent = '起点时间格式无效，请重新选择。';
      errEl.classList.remove('hidden');
      return;
    }
    if (parsedMs > getServerNowMs() + 300_000) {
      errEl.textContent = '新周期起点不能晚于当前时间。';
      errEl.classList.remove('hidden');
      return;
    }
    body.reset_at_ms = parsedMs;
  }

  const submitBtn = $('confirm-reset-btn');
  const origText = submitBtn.textContent;
  submitBtn.disabled = true;
  submitBtn.textContent = '提交中…';
  try {
    const res = await apiFetch('/api/v1/cycles/reset', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const openedCount = Array.isArray(res.cycles_opened) ? res.cycles_opened.length : 1;
    showToast(`已新开 ${openedCount} 个周期，正在重新统计…`, 'success');
    state.cycleId = null;
    state.range = 'cycle';
    closeResetModal();
    await fetchDashboardSummary();
  } catch (err) {
    if (err.status === 401 || err.status === 403) {
      handleManageError(err);
    } else {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = origText;
  }
}

function disarmUndo() {
  const btn = $('undo-cycle-btn');
  if (state.undoArmTimer) {
    clearTimeout(state.undoArmTimer);
    state.undoArmTimer = null;
  }
  if (btn && btn.classList.contains('is-armed')) {
    btn.classList.remove('is-armed');
    btn.textContent = '撤销上次重置';
  }
}

/** Two-step inline confirmation (replaces blocking window.confirm). */
async function handleUndoCycle() {
  const btn = $('undo-cycle-btn');
  const poolKey = $('undo-pool-select').value;
  const poolLabel = POOL_LABELS[poolKey] || poolKey;

  if (!btn.classList.contains('is-armed')) {
    btn.classList.add('is-armed');
    btn.textContent = '再点一次确认撤销';
    $('undo-cycle-status').textContent = `确认撤销「${poolLabel}」最近一次新开的周期，并恢复上一轮？4 秒内再次点击确认。`;
    state.undoArmTimer = setTimeout(() => updateUndoStatusHint(), UNDO_ARM_MS);
    return;
  }

  disarmUndo();
  btn.disabled = true;
  btn.textContent = '撤销中…';
  try {
    await apiFetch('/api/v1/cycles/undo', {
      method: 'POST',
      body: JSON.stringify({
        pool_key: poolKey,
        pool_mode: state.poolMode,
        member_id: state.poolMode === 'per_member' ? ($('reset-member-select').value || null) : null,
      }),
    });
    showToast(`已撤销「${poolLabel}」的上次重置，并恢复上一轮周期`, 'success');
    state.cycleId = null;
    closeResetModal();
    await fetchDashboardSummary();
  } catch (err) {
    handleManageError(err, '撤销失败');
  } finally {
    btn.textContent = '撤销上次重置';
    updateUndoStatusHint();
  }
}

/* ============================================================================
 * Admin Management Modal (admin only · /api/v1/admin/*)
 * ============================================================================ */

const ADMIN_TABS = ['shares', 'members', 'capacity', 'settings'];

function setAdminStatus(msg, type = 'info') {
  const el = $('admin-status');
  if (!msg) {
    el.textContent = '';
    el.classList.add('hidden');
    return;
  }
  el.textContent = msg;
  el.className = `admin-status is-${type}`;
}

function selectAdminTab(tab, focus = false) {
  if (!ADMIN_TABS.includes(tab)) return;
  state.admin.tab = tab;
  document.querySelectorAll('#admin-tabs .tab-btn').forEach((btn) => {
    const on = btn.dataset.tab === tab;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-selected', String(on));
    btn.tabIndex = on ? 0 : -1;
    if (on && focus) btn.focus();
  });
  ADMIN_TABS.forEach((t) => $(`admin-panel-${t}`).classList.toggle('hidden', t !== tab));
}

async function openAdminModal() {
  if (!isAdmin()) return;
  selectAdminTab(state.admin.tab);
  openModal('admin-modal-backdrop', { focusEl: $(`admin-tab-${state.admin.tab}`) });
  await loadAdminOverview();
}

async function loadAdminOverview({ quiet = false } = {}) {
  if (state.admin.loading) return;
  state.admin.loading = true;
  if (!quiet) setAdminStatus('正在加载管理数据…');
  try {
    const ov = await apiFetch('/api/v1/admin/overview');
    state.admin.overview = ov;
    resetShareDrafts();
    renderAdminAll();
    setAdminStatus('');
  } catch (err) {
    if (!handleManageError(err, '加载管理数据失败')) setAdminStatus(`加载失败：${err.message}`, 'error');
  } finally {
    state.admin.loading = false;
  }
}

function renderAdminAll() {
  renderSharesEditor();
  renderAdminMembers();
  renderCapacityEditor();
  renderModelWeightsEditor();
  renderSettingsForm();
}

function adminMembers() {
  return Array.isArray(state.admin.overview?.members) ? state.admin.overview.members : [];
}

function isActiveMember(m) {
  return !(m.active === false || m.active === 0);
}

function adminMemberColor(m, idx) {
  return safeColor(m.avatar_color, FALLBACK_COLORS[idx % FALLBACK_COLORS.length]);
}

function toHex6(c, fallback = '#3b82f6') {
  if (typeof c !== 'string') return fallback;
  if (HEX6_RE.test(c)) return c.toLowerCase();
  const m3 = /^#([0-9a-fA-F])([0-9a-fA-F])([0-9a-fA-F])$/.exec(c);
  return m3 ? `#${m3[1]}${m3[1]}${m3[2]}${m3[2]}${m3[3]}${m3[3]}`.toLowerCase() : fallback;
}

function mergeAdminMembers(res) {
  if (!state.admin.overview) return;
  if (Array.isArray(res?.members)) state.admin.overview.members = res.members;
  if (Number.isFinite(Number(res?.total_shares))) state.admin.overview.total_shares = res.total_shares;
}

/* ---------- Tab 1: shares editor (presets, stepper, live preview) ---------- */

function normalizeShares(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return NaN;
  return Math.round(n * 2) / 2;
}

function isValidShares(n) {
  return Number.isFinite(n) && n >= SHARES_MIN && n <= SHARES_MAX;
}

function resetShareDrafts() {
  state.admin.draftShares = new Map(
    adminMembers().filter(isActiveMember).map((m) => [m.member_id, Number(m.quota_shares) || 5])
  );
}

function weeklyCapacities() {
  const caps = Array.isArray(state.admin.overview?.pool_capacities) ? state.admin.overview.pool_capacities : [];
  const get = (key) => {
    const c = caps.find((x) => x.pool_key === key);
    const v = Number(c?.effective_eq_full_weekly_usd ?? c?.override_eq_full_weekly_usd ?? c?.auto_eq_full_weekly_usd ?? c?.default_eq_full_weekly_usd);
    return Number.isFinite(v) ? v : null;
  };
  return { gemini: get('gemini'), claude_gpt: get('claude_gpt') };
}

function renderSharesEditor() {
  const list = $('shares-list');
  const members = adminMembers().map((m, i) => ({ m, i })).filter(({ m }) => isActiveMember(m));
  if (members.length === 0) {
    list.innerHTML = '<div class="empty-state"><strong>没有启用中的成员</strong>请先在「成员与 Token」中新增或启用成员。</div>';
    updateSharesPreview();
    return;
  }
  list.innerHTML = members.map(({ m, i }) => {
    const id = m.member_id;
    const v = state.admin.draftShares.get(id);
    return `
      <div class="share-row" data-member-id="${escapeHtml(id)}">
        <div class="share-ident">
          ${dotHtml(adminMemberColor(m, i))}
          ${memberNameHtml(m.display_name)}
        </div>
        <div class="share-controls">
          <div class="preset-group" role="group" aria-label="快速预设份额">
            ${SHARE_PRESETS.map((p) => `<button type="button" class="preset-btn" data-preset="${p}" aria-pressed="false">${p}x</button>`).join('')}
          </div>
          <div class="stepper">
            <button type="button" class="step-btn" data-step="-0.5" aria-label="减少 0.5 份">−</button>
            <input type="number" class="step-input tnum" min="${SHARES_MIN}" max="${SHARES_MAX}" step="0.5" value="${escapeHtml(v)}" inputmode="decimal" aria-label="${escapeHtml(parseIdentity(m.display_name).full)} 的配额份额">
            <button type="button" class="step-btn" data-step="0.5" aria-label="增加 0.5 份">+</button>
          </div>
        </div>
        <div class="share-preview tnum"></div>
      </div>
    `;
  }).join('');
  updateSharesPreview();
}

function updateSharesPreview({ syncInputs = true } = {}) {
  const drafts = state.admin.draftShares;
  const values = [...drafts.values()];
  const allValid = values.length > 0 && values.every(isValidShares);
  const total = values.filter(isValidShares).reduce((s, v) => s + v, 0);
  const caps = weeklyCapacities();
  const originals = new Map(adminMembers().filter(isActiveMember).map((m) => [m.member_id, Number(m.quota_shares) || 5]));
  let dirty = false;

  document.querySelectorAll('#shares-list .share-row').forEach((row) => {
    const id = row.dataset.memberId;
    const v = drafts.get(id);
    const valid = isValidShares(v);
    if (valid && v !== originals.get(id)) dirty = true;
    if (!valid) dirty = true;
    row.classList.toggle('is-invalid', !valid);
    row.classList.toggle('is-changed', valid && v !== originals.get(id));
    row.querySelectorAll('.preset-btn').forEach((b) => {
      const on = valid && Number(b.dataset.preset) === v;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
    });
    const input = row.querySelector('.step-input');
    if (syncInputs && input && document.activeElement !== input) input.value = Number.isFinite(v) ? String(v) : input.value;
    row.querySelector('[data-step="-0.5"]').disabled = !valid || v <= SHARES_MIN;
    row.querySelector('[data-step="0.5"]').disabled = !valid || v >= SHARES_MAX;
    const preview = row.querySelector('.share-preview');
    if (!valid) {
      preview.innerHTML = `<span class="tone-red">份额需在 ${SHARES_MIN}–${SHARES_MAX} 之间</span>`;
      return;
    }
    const pct = total > 0 ? (v / total) * 100 : 0;
    const g = caps.gemini != null ? formatUsdCap(caps.gemini * pct / 100) : '—';
    const c = caps.claude_gpt != null ? formatUsdCap(caps.claude_gpt * pct / 100) : '—';
    preview.innerHTML = `占比 <strong>${escapeHtml(formatPct(pct))}</strong><span class="share-preview-caps"> · Gemini ${escapeHtml(g)} / Claude ${escapeHtml(c)} <span class="muted">每周</span></span>`;
  });

  $('shares-total').textContent = formatShares(total);
  $('shares-save-btn').disabled = !dirty || !allValid;
  $('shares-reset-btn').disabled = !dirty;
  $('shares-dirty-hint').classList.toggle('hidden', !dirty);
}

function setDraftShare(memberId, value) {
  if (!state.admin.draftShares.has(memberId)) return;
  state.admin.draftShares.set(memberId, value);
  updateSharesPreview();
}

async function saveShares() {
  const drafts = state.admin.draftShares;
  const items = [...drafts.entries()].map(([member_id, quota_shares]) => ({ member_id, quota_shares }));
  if (!items.length || !items.every((it) => isValidShares(it.quota_shares))) return;
  const btn = $('shares-save-btn');
  btn.disabled = true;
  btn.textContent = '保存中…';
  try {
    const res = await apiFetch('/api/v1/admin/members/shares', {
      method: 'PUT',
      body: JSON.stringify({ items }),
    });
    mergeAdminMembers(res);
    resetShareDrafts();
    renderSharesEditor();
    renderAdminMembers();
    showToast('份额分配已保存，看板已按新份额重算', 'success');
    fetchDashboardSummary({ silent: true });
  } catch (err) {
    handleManageError(err, '保存份额失败');
  } finally {
    btn.textContent = '保存份额分配';
    if (isModalOpen('admin-modal-backdrop')) updateSharesPreview();
  }
}

/* ---------- Tab 2: members & tokens ---------- */

function renderAdminMembers() {
  const list = $('admin-members-list');
  const members = adminMembers();
  if (members.length === 0) {
    list.innerHTML = '<div class="empty-state"><strong>还没有成员</strong>点击右上方「+ 新增成员」创建第一位成员。</div>';
    return;
  }
  list.innerHTML = members.map((m, i) => {
    const active = isActiveMember(m);
    const color = adminMemberColor(m, i);
    const seen = isPositiveMs(m.last_seen_at) ? `最近上报 ${formatRelativeTime(m.last_seen_at)}` : '尚未同步';
    const fid = `mem-${escapeHtml(m.member_id)}`;
    return `
      <form class="member-edit${active ? '' : ' is-inactive'}" data-member-id="${escapeHtml(m.member_id)}" autocomplete="off">
        <div class="member-edit-head">
          ${avatarHtml(m.display_name, color)}
          <div class="member-edit-ident">
            ${memberNameHtml(m.display_name)}
            <span class="member-edit-sub"><span class="mono">${escapeHtml(m.member_id)}</span> · ${escapeHtml(formatShares(m.quota_shares))} · ${escapeHtml(m.device_count || 0)} 台设备 · ${escapeHtml(seen)}</span>
          </div>
          <span class="badge ${active ? 'badge-green' : 'badge-neutral'}">${active ? '启用中' : '已停用'}</span>
        </div>
        <div class="member-edit-fields">
          <div class="field-mini field-grow">
            <label class="field-label" for="${fid}-name">昵称</label>
            <input id="${fid}-name" class="text-input" name="display_name" type="text" maxlength="64" required value="${escapeHtml(m.display_name)}">
          </div>
          <div class="field-mini">
            <label class="field-label" for="${fid}-color">颜色</label>
            <input id="${fid}-color" class="color-input" name="avatar_color" type="color" value="${escapeHtml(toHex6(m.avatar_color, color))}">
          </div>
          <label class="switch" for="${fid}-active">
            <input id="${fid}-active" name="active" type="checkbox" ${active ? 'checked' : ''}>
            <span class="switch-track" aria-hidden="true"></span>
            <span class="switch-label">启用</span>
          </label>
        </div>
        <div class="member-edit-actions">
          <button type="button" class="btn btn-ghost btn-sm" data-action="rotate">轮换 Token</button>
          <button type="submit" class="btn btn-primary btn-sm" data-action="save" disabled>保存</button>
        </div>
      </form>
    `;
  }).join('');
}

function memberFormChanges(form) {
  const m = adminMembers().find((x) => x.member_id === form.dataset.memberId);
  if (!m) return {};
  const changes = {};
  const name = form.elements.display_name.value.trim();
  const color = form.elements.avatar_color.value.toLowerCase();
  const active = form.elements.active.checked;
  if (name && name !== String(m.display_name ?? '')) changes.display_name = name;
  if (HEX6_RE.test(color) && color !== toHex6(m.avatar_color, '')) changes.avatar_color = color;
  if (active !== isActiveMember(m)) changes.active = active ? 1 : 0;
  return changes;
}

function refreshMemberFormState(form) {
  const changes = memberFormChanges(form);
  const nameOk = form.elements.display_name.value.trim().length > 0;
  form.querySelector('[data-action="save"]').disabled = !nameOk || Object.keys(changes).length === 0;
}

async function saveMemberForm(form) {
  const changes = memberFormChanges(form);
  if (!Object.keys(changes).length) return;
  const id = form.dataset.memberId;
  const btn = form.querySelector('[data-action="save"]');
  btn.disabled = true;
  btn.textContent = '保存中…';
  try {
    const res = await apiFetch(`/api/v1/admin/members/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(changes),
    });
    if (Array.isArray(res?.members)) {
      mergeAdminMembers(res);
    } else if (res?.member) {
      const arr = adminMembers();
      const k = arr.findIndex((x) => x.member_id === id);
      if (k >= 0) arr[k] = { ...arr[k], ...res.member };
    }
    resetShareDrafts();
    renderAdminAll();
    showToast('成员信息已保存', 'success');
    fetchDashboardSummary({ silent: true });
  } catch (err) {
    handleManageError(err, '保存成员失败');
    btn.textContent = '保存';
    btn.disabled = false;
  }
}

function disarmRotate() {
  const arm = state.admin.rotateArm;
  if (!arm) return;
  clearTimeout(arm.timer);
  const btn = document.querySelector(`.member-edit[data-member-id="${CSS.escape(arm.memberId)}"] [data-action="rotate"]`);
  if (btn) {
    btn.classList.remove('is-armed', 'btn-danger-outline');
    btn.classList.add('btn-ghost');
    btn.textContent = '轮换 Token';
  }
  state.admin.rotateArm = null;
}

async function rotateMemberToken(form, btn) {
  const id = form.dataset.memberId;
  if (!state.admin.rotateArm || state.admin.rotateArm.memberId !== id) {
    disarmRotate();
    btn.classList.remove('btn-ghost');
    btn.classList.add('btn-danger-outline', 'is-armed');
    btn.textContent = '再点一次：旧 Token 将失效';
    state.admin.rotateArm = { memberId: id, timer: setTimeout(disarmRotate, UNDO_ARM_MS) };
    return;
  }
  disarmRotate();
  btn.disabled = true;
  btn.textContent = '轮换中…';
  try {
    const res = await apiFetch(`/api/v1/admin/members/${encodeURIComponent(id)}/rotate-token`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    const m = adminMembers().find((x) => x.member_id === id);
    showSecretPanel(`已为「${parseIdentity(m?.display_name || id).full}」轮换 Token`, res.token, res.config_json);
    showToast('Token 已轮换，旧 Token 立即失效', 'success');
  } catch (err) {
    handleManageError(err, '轮换 Token 失败');
  } finally {
    btn.disabled = false;
    btn.textContent = '轮换 Token';
  }
}

function showSecretPanel(title, token, configJson) {
  $('admin-secret-title').textContent = title;
  $('admin-secret-token').value = String(token ?? '');
  $('admin-secret-config').value = configJson ? JSON.stringify(configJson, null, 2) : '';
  const panel = $('admin-secret-panel');
  panel.classList.remove('hidden');
  panel.scrollIntoView({ block: 'nearest' });
  panel.querySelector('[data-copy-target]')?.focus({ preventScroll: true });
}

function clearSecretPanel() {
  $('admin-secret-token').value = '';
  $('admin-secret-config').value = '';
  $('admin-secret-title').textContent = '';
  $('admin-secret-panel').classList.add('hidden');
}

async function copyFromField(btn) {
  const el = $(btn.dataset.copyTarget);
  if (!el || !el.value) return;
  let ok = false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(el.value);
      ok = true;
    }
  } catch { /* fall back */ }
  if (!ok) {
    el.focus();
    el.select();
    try { ok = document.execCommand('copy'); } catch { ok = false; }
  }
  const orig = btn.dataset.origText || btn.textContent;
  btn.dataset.origText = orig;
  btn.textContent = ok ? '已复制 ✓' : '请手动复制';
  setTimeout(() => { btn.textContent = orig; }, 1600);
}

function toggleAddForm(show) {
  const form = $('admin-add-form');
  const open = show ?? form.classList.contains('hidden');
  form.classList.toggle('hidden', !open);
  $('admin-add-toggle-btn').setAttribute('aria-expanded', String(open));
  $('add-member-error').classList.add('hidden');
  if (open) {
    $('add-member-id').focus();
  } else {
    form.reset();
  }
}

async function submitAddMember(ev) {
  ev.preventDefault();
  const errEl = $('add-member-error');
  const fail = (msg) => { errEl.textContent = msg; errEl.classList.remove('hidden'); };
  errEl.classList.add('hidden');

  const memberId = $('add-member-id').value.trim();
  const displayName = $('add-member-name').value.trim();
  const shares = normalizeShares($('add-member-shares').value);
  const color = $('add-member-color').value.toLowerCase();
  const email = $('add-member-email').value.trim();

  if (!MEMBER_ID_RE.test(memberId)) return fail('成员 ID 只能包含小写字母、数字、_ 和 -，长度 2–32。');
  if (!displayName || displayName.length > 64) return fail('请填写显示名称（最多 64 个字符）。');
  if (!isValidShares(shares)) return fail(`配额份额需在 ${SHARES_MIN}–${SHARES_MAX} 之间。`);
  if (!HEX6_RE.test(color)) return fail('头像颜色格式无效。');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail('邮箱格式不正确。');

  const body = { member_id: memberId, display_name: displayName, avatar_color: color, quota_shares: shares };
  if (email) body.email = email;

  const btn = $('admin-add-submit-btn');
  btn.disabled = true;
  btn.textContent = '创建中…';
  try {
    const res = await apiFetch('/api/v1/admin/members', { method: 'POST', body: JSON.stringify(body) });
    toggleAddForm(false);
    await loadAdminOverview({ quiet: true });
    showSecretPanel(`已创建成员「${displayName}」`, res.token, res.config_json);
    showToast('成员已创建，请复制 Token 发给对方', 'success');
    fetchDashboardSummary({ silent: true });
  } catch (err) {
    if (err.status === 409) fail('这个成员 ID 已存在，请换一个。');
    else if (!handleManageError(err, '创建成员失败')) fail(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '创建并生成 Token';
  }
}

/* ---------- Tab 3: pool capacity overrides ---------- */

function renderCapacityEditor() {
  const host = $('admin-capacity-list');
  const caps = Array.isArray(state.admin.overview?.pool_capacities) ? state.admin.overview.pool_capacities : [];
  if (!caps.length) {
    host.innerHTML = '<div class="empty-state">服务端未返回满池容量信息。</div>';
    return;
  }
  const order = ['gemini', 'claude_gpt'];
  const sorted = [...caps].sort((a, b) => order.indexOf(a.pool_key) - order.indexOf(b.pool_key));
  host.innerHTML = sorted.map((c) => {
    const key = c.pool_key;
    const name = c.pool_family || POOL_LABELS[key] || key;
    const win = (label, suffix) => {
      const eff = c[`effective_eq_full_${suffix}_usd`];
      const src = c[`source_${suffix}`] || 'default_baseline';
      const auto = c[`auto_eq_full_${suffix}_usd`];
      const samples = Number(c[`auto_samples_${suffix}`]) || 0;
      const def = c[`default_eq_full_${suffix}_usd`];
      const ov = c[`override_eq_full_${suffix}_usd`];
      const inputId = `cap-${escapeHtml(key)}-${suffix}`;
      return `
        <div class="cap-window">
          <div class="cap-window-head">
            <span class="cap-window-title">${escapeHtml(label)}</span>
            <span class="cap-effective">当前生效 <strong class="tnum">${escapeHtml(formatUsdCap(eff))}</strong></span>
            <span class="badge cap-badge cap-${escapeHtml(src)}">${escapeHtml(CAPACITY_SOURCE_LABELS[src] || src)}</span>
          </div>
          <div class="cap-stats tnum">
            <span>自动校准 <strong>${auto != null ? escapeHtml(formatUsdCap(auto)) : '—'}</strong>${samples ? ` · ${escapeHtml(samples)} 样本` : ''}</span>
            <span>默认基准 <strong>${escapeHtml(formatUsdCap(def))}</strong></span>
          </div>
          <div class="cap-override">
            <label class="field-label" for="${inputId}">手动覆写（USD）</label>
            <input id="${inputId}" class="text-input tnum" name="override_${suffix}" type="number" min="1" max="1000000" step="any" inputmode="decimal" placeholder="留空 = 不覆写" value="${ov != null ? escapeHtml(ov) : ''}">
          </div>
        </div>
      `;
    };
    return `
      <form class="capacity-card pool-${escapeHtml(key)}" data-pool-key="${escapeHtml(key)}" novalidate>
        <div class="capacity-head">
          <span class="pool-mark pool-mark-sm" aria-hidden="true">${escapeHtml(POOL_MARKS[key] || '·')}</span>
          <h3 class="capacity-name">${escapeHtml(name)}</h3>
          <span class="capacity-meta">${isPositiveMs(c.auto_observed_at_ms) ? `自动校准于 ${escapeHtml(formatUtc8DateTime(c.auto_observed_at_ms))}` : '尚未收到自动校准'}</span>
        </div>
        <div class="cap-windows">
          ${win('5 小时窗口', '5h')}
          ${win('周额度', 'weekly')}
        </div>
        <div class="form-error hidden" role="alert"></div>
        <div class="modal-actions">
          <button type="button" class="btn btn-ghost btn-sm" data-action="clear">恢复自动校准</button>
          <button type="submit" class="btn btn-primary btn-sm">保存覆写</button>
        </div>
      </form>
    `;
  }).join('');
}

async function submitCapacity(form, { clear = false } = {}) {
  const errEl = form.querySelector('.form-error');
  errEl.classList.add('hidden');
  const parse = (raw) => {
    const s = String(raw ?? '').trim();
    if (!s) return null;
    const n = Number(s);
    return Number.isFinite(n) && n >= 1 && n <= 1_000_000 ? n : NaN;
  };
  const body = {
    pool_key: form.dataset.poolKey,
    override_eq_full_5h_usd: clear ? null : parse(form.elements.override_5h.value),
    override_eq_full_weekly_usd: clear ? null : parse(form.elements.override_weekly.value),
  };
  if (Number.isNaN(body.override_eq_full_5h_usd) || Number.isNaN(body.override_eq_full_weekly_usd)) {
    errEl.textContent = '覆写值需为 1 – 1,000,000 之间的数字，留空表示不覆写。';
    errEl.classList.remove('hidden');
    return;
  }
  const buttons = form.querySelectorAll('button');
  buttons.forEach((b) => { b.disabled = true; });
  try {
    const res = await apiFetch('/api/v1/admin/pool-capacities', { method: 'PUT', body: JSON.stringify(body) });
    if (Array.isArray(res?.pool_capacities)) state.admin.overview.pool_capacities = res.pool_capacities;
    renderCapacityEditor();
    updateSharesPreview();
    showToast(clear ? '已恢复自动校准 / 默认基准' : '满池容量覆写已保存', 'success');
    fetchDashboardSummary({ silent: true });
  } catch (err) {
    if (!handleManageError(err, '保存满池容量失败')) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
    buttons.forEach((b) => { b.disabled = false; });
  }
}

/* ---------- Tab 3 (bottom): model quota weights ---------- */

function parseOverrideMultiplier(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= WEIGHT_MIN && n <= WEIGHT_MAX ? n : NaN;
}

function renderModelWeightsEditor() {
  const host = $('admin-weights-list');
  const actions = $('admin-weights-actions');
  const errEl = $('admin-weights-error');
  if (errEl) errEl.classList.add('hidden');
  const weights = Array.isArray(state.admin.overview?.model_weights) ? state.admin.overview.model_weights : [];
  if (!weights.length) {
    host.innerHTML = `
      <div class="empty-state">
        <strong>暂未发现模型倍率记录</strong>
        采集器上报各池模型用量或 usage-monitor 倍率校准数据后，这里会自动展示并支持手动锁定。
      </div>
    `;
    actions?.classList.add('hidden');
    return;
  }

  actions?.classList.remove('hidden');
  const byPool = new Map();
  for (const w of weights) {
    const pk = String(w.pool_key || 'other');
    if (!byPool.has(pk)) byPool.set(pk, []);
    byPool.get(pk).push(w);
  }
  const poolKeys = [...byPool.keys()].sort((a, b) => (POOL_ORDER[a] ?? 9) - (POOL_ORDER[b] ?? 9));

  host.innerHTML = poolKeys.map((poolKey) => {
    const items = byPool.get(poolKey) || [];
    const poolName = POOL_LABELS[poolKey] || poolKey;
    const rowsHtml = items.map((w, idx) => {
      const label = String(w.model_label || w.series_key || '未命名系列');
      const seriesKey = String(w.series_key || '');
      const srcMeta = weightSourceMeta(w.source);
      const effText = formatMultiplier(w.effective_multiplier ?? 1);
      const autoText = formatWeightAutoText(w);
      const obsTitle = isPositiveMs(w.auto_observed_at_ms)
        ? `最近同步 ${formatUtc8DateTime(w.auto_observed_at_ms)}`
        : '';
      const hasOverride = w.override_multiplier != null && Number.isFinite(Number(w.override_multiplier));
      const inputId = `weight-${escapeHtml(poolKey)}-${idx}`;
      return `
        <div class="weight-row"
          data-pool-key="${escapeHtml(poolKey)}"
          data-series-key="${escapeHtml(seriesKey)}"
          data-model-label="${escapeHtml(label)}"
          data-has-override="${hasOverride ? '1' : '0'}">
          <div class="weight-info">
            <div class="weight-title-row">
              <span class="weight-label" title="${escapeHtml(`${label}${seriesKey && seriesKey !== label ? ` (${seriesKey})` : ''}`)}">${escapeHtml(label)}</span>
              <span class="badge cap-badge ${escapeHtml(srcMeta.cls)}">${escapeHtml(srcMeta.label)}</span>
              <span class="weight-eff tnum">生效 ${escapeHtml(effText)}</span>
            </div>
            <div class="weight-auto-meta tnum"${obsTitle ? ` title="${escapeHtml(obsTitle)}"` : ''}>${escapeHtml(autoText)}</div>
          </div>
          <div class="weight-controls">
            <div class="weight-input-wrap">
              <input
                id="${inputId}"
                type="number"
                class="text-input weight-input tnum"
                min="${WEIGHT_MIN}"
                max="${WEIGHT_MAX}"
                step="any"
                inputmode="decimal"
                placeholder="自动"
                value="${hasOverride ? escapeHtml(w.override_multiplier) : ''}"
                aria-label="${escapeHtml(`${label} 手动锁定倍率（留空即自动）`)}"
              >
              <span class="weight-unit" aria-hidden="true">×</span>
            </div>
            <button type="button" class="btn btn-ghost btn-xs weight-reset-btn" data-action="reset-weight" ${hasOverride ? '' : 'disabled'} title="清除手动锁定，恢复自动校准">恢复自动</button>
          </div>
        </div>
      `;
    }).join('');

    return `
      <div class="weights-pool-card pool-${escapeHtml(poolKey)}">
        <div class="weights-pool-head">
          <span class="pool-mark pool-mark-sm" aria-hidden="true">${escapeHtml(POOL_MARKS[poolKey] || '·')}</span>
          <h4 class="weights-pool-name">${escapeHtml(poolName)}</h4>
          <span class="weights-pool-count tnum">${escapeHtml(items.length)} 个系列</span>
        </div>
        <div class="weights-rows">${rowsHtml}</div>
      </div>
    `;
  }).join('');
}

async function submitModelWeights(ev) {
  ev.preventDefault();
  const errEl = $('admin-weights-error');
  errEl.classList.add('hidden');
  const rows = Array.from(document.querySelectorAll('#admin-weights-list .weight-row'));
  if (!rows.length) return;

  const items = [];
  let hasInvalid = false;
  for (const row of rows) {
    const input = row.querySelector('.weight-input');
    const parsed = parseOverrideMultiplier(input?.value);
    const invalid = Number.isNaN(parsed);
    row.classList.toggle('is-invalid', invalid);
    if (invalid) {
      hasInvalid = true;
      continue;
    }
    items.push({
      pool_key: row.dataset.poolKey,
      series_key: row.dataset.seriesKey,
      model_label: row.dataset.modelLabel,
      override_multiplier: parsed,
    });
  }
  if (hasInvalid) {
    errEl.textContent = `手动锁定倍率需在 ${WEIGHT_MIN} – ${WEIGHT_MAX} 之间，留空表示恢复自动校准。`;
    errEl.classList.remove('hidden');
    return;
  }

  const form = $('admin-weights-form');
  const saveBtn = $('admin-weights-save-btn');
  const buttons = form.querySelectorAll('button');
  buttons.forEach((b) => { b.disabled = true; });
  if (saveBtn) saveBtn.textContent = '保存中…';
  try {
    const res = await apiFetch('/api/v1/admin/model-weights', {
      method: 'PUT',
      body: JSON.stringify({ items }),
    });
    if (Array.isArray(res?.model_weights) && state.admin.overview) {
      state.admin.overview.model_weights = res.model_weights;
    }
    renderModelWeightsEditor();
    showToast('模型扣额倍率已保存，看板已刷新', 'success');
    fetchDashboardSummary({ silent: true });
  } catch (err) {
    if (!handleManageError(err, '保存模型倍率失败')) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
    form.querySelectorAll('.weight-row').forEach((row) => {
      const resetBtn = row.querySelector('[data-action="reset-weight"]');
      const inp = row.querySelector('.weight-input');
      if (resetBtn) resetBtn.disabled = row.dataset.hasOverride !== '1' && String(inp?.value ?? '').trim() === '';
    });
  } finally {
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = '保存倍率';
    }
  }
}

async function resetSingleModelWeight(row, btn) {
  if (!row) return;
  const errEl = $('admin-weights-error');
  errEl.classList.add('hidden');
  const input = row.querySelector('.weight-input');
  const label = row.dataset.modelLabel || row.dataset.seriesKey || '该模型';

  // If no saved override on server, just clear unsaved input locally
  if (row.dataset.hasOverride !== '1') {
    if (input) input.value = '';
    row.classList.remove('is-invalid');
    if (btn) btn.disabled = true;
    return;
  }

  const form = $('admin-weights-form');
  const saveBtn = $('admin-weights-save-btn');
  const buttons = form.querySelectorAll('button');
  buttons.forEach((b) => { b.disabled = true; });
  const origText = btn?.textContent || '恢复自动';
  if (btn) btn.textContent = '恢复中…';
  try {
    const res = await apiFetch('/api/v1/admin/model-weights', {
      method: 'PUT',
      body: JSON.stringify({
        items: [{
          pool_key: row.dataset.poolKey,
          series_key: row.dataset.seriesKey,
          model_label: label,
          override_multiplier: null,
        }],
      }),
    });
    if (Array.isArray(res?.model_weights) && state.admin.overview) {
      state.admin.overview.model_weights = res.model_weights;
    }
    renderModelWeightsEditor();
    showToast(`已将「${label}」恢复为自动校准`, 'success');
    fetchDashboardSummary({ silent: true });
  } catch (err) {
    if (!handleManageError(err, '恢复自动倍率失败')) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
    form.querySelectorAll('.weight-row').forEach((r) => {
      const resetBtn = r.querySelector('[data-action="reset-weight"]');
      const inp = r.querySelector('.weight-input');
      if (resetBtn) resetBtn.disabled = r.dataset.hasOverride !== '1' && String(inp?.value ?? '').trim() === '';
    });
    if (btn) btn.textContent = origText;
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}

/* ---------- Tab 4: settings ---------- */

function renderSettingsForm() {
  const s = state.admin.overview?.settings || {};
  $('admin-tracking-start').value = isPositiveMs(Number(s.tracking_start_ms)) ? toUtc8InputValue(Number(s.tracking_start_ms)) : '';
  $('admin-pool-mode').value = s.pool_mode === 'per_member' ? 'per_member' : 'shared';
  $('admin-latest-version').value = s.latest_collector_version || '';
  $('admin-release-url').value = s.release_download_url || '';
  $('admin-settings-error').classList.add('hidden');
}

async function submitSettings(ev) {
  ev.preventDefault();
  const errEl = $('admin-settings-error');
  errEl.classList.add('hidden');
  const raw = $('admin-tracking-start').value.trim();
  const ms = raw ? Date.parse(`${raw.length === 16 ? `${raw}:00` : raw}+08:00`) : NaN;
  if (!Number.isFinite(ms) || ms <= 0) {
    errEl.textContent = '请选择有效的起算时间。';
    errEl.classList.remove('hidden');
    return;
  }
  const rawVer = $('admin-latest-version').value.trim();
  if (rawVer && !parseSemverTuple(rawVer)) {
    errEl.textContent = '最新采集器版本格式不正确，请使用语义版本号（如 1.3.0）。';
    errEl.classList.remove('hidden');
    return;
  }
  const rawUrl = $('admin-release-url').value.trim();
  if (rawUrl && !safeHttpsUrl(rawUrl)) {
    errEl.textContent = '更新包 / Release 链接必须是有效的 https:// 网址，或留空。';
    errEl.classList.remove('hidden');
    return;
  }
  const body = {
    tracking_start_ms: ms,
    pool_mode: $('admin-pool-mode').value === 'per_member' ? 'per_member' : 'shared',
    release_download_url: rawUrl,
  };
  if (rawVer) body.latest_collector_version = rawVer.replace(/^v/i, '');
  const btn = $('admin-settings-save-btn');
  btn.disabled = true;
  btn.textContent = '保存中…';
  try {
    const res = await apiFetch('/api/v1/admin/settings', { method: 'PUT', body: JSON.stringify(body) });
    if (res?.settings && state.admin.overview) state.admin.overview.settings = res.settings;
    renderSettingsForm();
    showToast('设置已保存', 'success');
    fetchDashboardSummary({ silent: true });
  } catch (err) {
    if (!handleManageError(err, '保存设置失败')) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  } finally {
    btn.disabled = false;
    btn.textContent = '保存设置';
  }
}

function bindAdminEvents() {
  $('open-admin-modal-btn').addEventListener('click', openAdminModal);
  $('close-admin-modal-btn').addEventListener('click', () => closeModal('admin-modal-backdrop'));
  $('admin-modal-backdrop').addEventListener('mousedown', (ev) => {
    if (ev.target === $('admin-modal-backdrop')) closeModal('admin-modal-backdrop');
  });

  // Tabs (click + roving arrow keys)
  const tabs = $('admin-tabs');
  tabs.addEventListener('click', (ev) => {
    const btn = ev.target.closest('.tab-btn[data-tab]');
    if (btn) selectAdminTab(btn.dataset.tab);
  });
  tabs.addEventListener('keydown', (ev) => {
    const i = ADMIN_TABS.indexOf(state.admin.tab);
    let next = -1;
    if (ev.key === 'ArrowRight') next = (i + 1) % ADMIN_TABS.length;
    else if (ev.key === 'ArrowLeft') next = (i - 1 + ADMIN_TABS.length) % ADMIN_TABS.length;
    else if (ev.key === 'Home') next = 0;
    else if (ev.key === 'End') next = ADMIN_TABS.length - 1;
    if (next < 0) return;
    ev.preventDefault();
    selectAdminTab(ADMIN_TABS[next], true);
  });

  // Tab 1: shares
  const sharesList = $('shares-list');
  sharesList.addEventListener('click', (ev) => {
    const row = ev.target.closest('.share-row');
    if (!row) return;
    const id = row.dataset.memberId;
    const preset = ev.target.closest('.preset-btn');
    if (preset) { setDraftShare(id, Number(preset.dataset.preset)); return; }
    const step = ev.target.closest('.step-btn');
    if (step) {
      const cur = state.admin.draftShares.get(id);
      const base = isValidShares(cur) ? cur : 5;
      setDraftShare(id, Math.min(SHARES_MAX, Math.max(SHARES_MIN, normalizeShares(base + Number(step.dataset.step)))));
    }
  });
  sharesList.addEventListener('input', (ev) => {
    if (!ev.target.classList.contains('step-input')) return;
    const id = ev.target.closest('.share-row').dataset.memberId;
    state.admin.draftShares.set(id, normalizeShares(ev.target.value));
    updateSharesPreview({ syncInputs: false });
  });
  sharesList.addEventListener('change', (ev) => {
    if (!ev.target.classList.contains('step-input')) return;
    const v = state.admin.draftShares.get(ev.target.closest('.share-row').dataset.memberId);
    if (Number.isFinite(v)) ev.target.value = String(v);
  });
  $('shares-equalize-btn').addEventListener('click', () => {
    const drafts = state.admin.draftShares;
    if (!drafts.size) return;
    for (const id of drafts.keys()) drafts.set(id, 5);
    updateSharesPreview();
    showToast('已设为均分（每人 5x），确认无误后点「保存份额分配」', 'info');
  });
  $('shares-reset-btn').addEventListener('click', () => {
    resetShareDrafts();
    renderSharesEditor();
  });
  $('shares-save-btn').addEventListener('click', saveShares);

  // Tab 2: members
  $('admin-add-toggle-btn').addEventListener('click', () => toggleAddForm());
  $('admin-add-cancel-btn').addEventListener('click', () => toggleAddForm(false));
  $('admin-add-form').addEventListener('submit', submitAddMember);
  $('admin-secret-close-btn').addEventListener('click', clearSecretPanel);
  const memberList = $('admin-members-list');
  memberList.addEventListener('input', (ev) => {
    const form = ev.target.closest('.member-edit');
    if (form) refreshMemberFormState(form);
  });
  memberList.addEventListener('change', (ev) => {
    const form = ev.target.closest('.member-edit');
    if (form) refreshMemberFormState(form);
  });
  memberList.addEventListener('submit', (ev) => {
    const form = ev.target.closest('.member-edit');
    if (!form) return;
    ev.preventDefault();
    saveMemberForm(form);
  });
  memberList.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-action="rotate"]');
    if (btn) rotateMemberToken(btn.closest('.member-edit'), btn);
  });
  $('admin-modal-backdrop').addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-copy-target]');
    if (btn) copyFromField(btn);
  });

  // Tab 3: capacity & model weights
  const capList = $('admin-capacity-list');
  capList.addEventListener('submit', (ev) => {
    const form = ev.target.closest('.capacity-card');
    if (!form) return;
    ev.preventDefault();
    submitCapacity(form);
  });
  capList.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-action="clear"]');
    if (btn) submitCapacity(btn.closest('.capacity-card'), { clear: true });
  });

  const weightsForm = $('admin-weights-form');
  weightsForm.addEventListener('submit', submitModelWeights);
  const weightsList = $('admin-weights-list');
  weightsList.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-action="reset-weight"]');
    if (btn) resetSingleModelWeight(btn.closest('.weight-row'), btn);
  });
  weightsList.addEventListener('input', (ev) => {
    if (!ev.target.classList.contains('weight-input')) return;
    const row = ev.target.closest('.weight-row');
    if (!row) return;
    row.classList.remove('is-invalid');
    $('admin-weights-error').classList.add('hidden');
    const resetBtn = row.querySelector('[data-action="reset-weight"]');
    if (resetBtn) {
      resetBtn.disabled = row.dataset.hasOverride !== '1' && ev.target.value.trim() === '';
    }
  });

  // Tab 4: settings
  $('admin-settings-form').addEventListener('submit', submitSettings);
  $('admin-open-reset-btn').addEventListener('click', () => {
    closeModal('admin-modal-backdrop', { restoreFocus: false });
    openResetModal({ returnFocus: $('open-admin-modal-btn') });
  });
}


/* ============================================================================
 * Event Binding & Boot
 * ============================================================================ */

function bindEvents() {
  // Password visibility toggle
  $('toggle-token-vis').addEventListener('click', () => {
    const inp = $('viewer-token-input');
    const show = inp.type === 'password';
    inp.type = show ? 'text' : 'password';
    const btn = $('toggle-token-vis');
    btn.setAttribute('aria-pressed', String(show));
    btn.setAttribute('aria-label', show ? '隐藏口令' : '显示口令');
  });

  // Login form
  $('login-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    setAuthError('');
    const token = $('viewer-token-input').value.trim();
    if (!token) {
      setAuthError('请输入家庭口令。');
      return;
    }
    const btn = $('login-submit-btn');
    btn.disabled = true;
    btn.textContent = '验证中…';
    try {
      await loginWithToken(token);
      $('viewer-token-input').value = '';
      showView('dashboard');
      startTimers();
      await fetchDashboardSummary();
    } catch (err) {
      setAuthError(err.status === 401 ? '家庭口令不正确，请重试。' : err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = '进入看板';
    }
  });

  // Theme toggle
  $('theme-toggle-btn').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme') || 'light';
    applyTheme(cur === 'dark' ? 'light' : 'dark', true);
  });

  // Refresh & retry
  $('refresh-btn').addEventListener('click', () => fetchDashboardSummary());
  $('retry-load-btn').addEventListener('click', () => fetchDashboardSummary());

  // Logout
  $('logout-btn').addEventListener('click', async () => {
    try {
      await apiFetch('/api/v1/auth/logout', { method: 'POST' });
    } catch {
      // Ignore network errors on logout
    }
    state.authenticated = false;
    state.summary = null;
    setRole(null);
    state.admin.overview = null;
    stopTimers();
    showView('auth');
    showToast('已退出登录', 'info');
  });

  // Range switcher
  $('range-switcher').addEventListener('click', (ev) => {
    const btn = ev.target.closest('.seg-btn[data-range]');
    if (!btn) return;
    state.cycleId = null;
    state.range = btn.dataset.range;
    syncToolbarUI();
    fetchDashboardSummary();
  });

  // History cycle dropdown
  $('history-cycle-select').addEventListener('change', (ev) => {
    const val = ev.target.value;
    state.cycleId = val ? Number(val) : null;
    syncToolbarUI();
    fetchDashboardSummary();
  });

  $('exit-history-btn').addEventListener('click', () => {
    state.cycleId = null;
    state.range = 'cycle';
    syncToolbarUI();
    fetchDashboardSummary();
  });

  // Pool filter
  $('pool-filter').addEventListener('click', (ev) => {
    const btn = ev.target.closest('.seg-btn[data-pool]');
    if (!btn) return;
    state.pool = btn.dataset.pool;
    syncToolbarUI();
    fetchDashboardSummary();
  });

  // Pool view mode toggle
  $('pool-mode-toggle').addEventListener('click', (ev) => {
    const btn = ev.target.closest('.seg-btn[data-pool-mode]');
    if (!btn) return;
    state.poolMode = btn.dataset.poolMode;
    state.poolModeInitialized = true;
    syncToolbarUI();
    fetchDashboardSummary();
  });

  // Models table sorting (client-side)
  $('models-table').querySelector('thead').addEventListener('click', (ev) => {
    const btn = ev.target.closest('.th-sort[data-sort]');
    if (!btn) return;
    const key = btn.dataset.sort;
    const isText = key === 'model' || key === 'pool';
    if (state.modelsSort.key === key) {
      state.modelsSort.dir = state.modelsSort.dir === 'asc' ? 'desc' : 'asc';
    } else {
      state.modelsSort = { key, dir: isText ? 'asc' : 'desc' };
    }
    if (state.summary) renderModelsTable(state.summary);
  });

  // Allocation bar hover / tap tooltips
  bindAllocationInteractions();

  // Manual cycle reset modal (admin)
  $('open-reset-modal-btn').addEventListener('click', () => openResetModal());
  $('close-reset-modal-btn').addEventListener('click', closeResetModal);
  $('cancel-reset-btn').addEventListener('click', closeResetModal);
  $('reset-modal-backdrop').addEventListener('mousedown', (ev) => {
    if (ev.target === $('reset-modal-backdrop')) closeResetModal();
  });
  document.addEventListener('keydown', handleModalKeydown);
  $('manual-reset-form').addEventListener('submit', handleManualResetSubmit);
  $('undo-pool-select').addEventListener('change', updateUndoStatusHint);
  $('reset-member-select').addEventListener('change', updateUndoStatusHint);
  $('undo-cycle-btn').addEventListener('click', handleUndoCycle);

  // Admin management modal
  bindAdminEvents();

  // Refresh promptly when returning to a stale tab
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.authenticated && !state.loading
      && state.lastFetchedAtMs && Date.now() - state.lastFetchedAtMs > AUTO_REFRESH_MS) {
      fetchDashboardSummary({ silent: true });
    }
  });

  // Sync theme if OS preference changes and user hasn't explicitly set one
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (ev) => {
    let saved = null;
    try { saved = localStorage.getItem(THEME_STORAGE_KEY); } catch { /* storage blocked */ }
    if (!saved) {
      applyTheme(ev.matches ? 'dark' : 'light', false);
    }
  });
}

applyTheme(resolveInitialTheme(), false);
bindEvents();
bootstrapAuth();
