-- ============================================================================
-- Antigravity Family Quota Monitor — Cloudflare D1 (SQLite) Schema v1
-- Domain: quota.example.com
-- Timezone: Asia/Shanghai (UTC+8)
-- Default 20x activation cutoff: 2026-12-10T00:00:00+08:00 (1796832000000 ms)
-- ============================================================================

PRAGMA foreign_keys = ON;

-- ----------------------------------------------------------------------------
-- 1. Runtime Group Settings
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS app_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES
  ('timezone',          'Asia/Shanghai', 1796832000000),
  ('pool_mode',         'shared',        1796832000000),
  ('tracking_start_ms', '1796832000000', 1796832000000);

-- ----------------------------------------------------------------------------
-- 2. Family Members (Per-member ingest tokens; server derives member_id)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS members (
  member_id         TEXT PRIMARY KEY,
  display_name      TEXT NOT NULL,
  avatar_color      TEXT NOT NULL DEFAULT '#3b82f6',
  quota_shares      REAL NOT NULL DEFAULT 5,
  ingest_token_hash TEXT NOT NULL UNIQUE,
  active            INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

-- ----------------------------------------------------------------------------
-- 3. Member Devices (Persistent PCs/Macs/Linux + Ephemeral Colab containers)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS devices (
  member_id             TEXT NOT NULL REFERENCES members(member_id) ON DELETE CASCADE,
  device_id             TEXT NOT NULL,
  device_label          TEXT NOT NULL,
  os                    TEXT NOT NULL CHECK (os IN ('win32', 'darwin', 'linux')),
  is_ephemeral          INTEGER NOT NULL DEFAULT 0 CHECK (is_ephemeral IN (0, 1)),
  account_mode          TEXT NOT NULL DEFAULT 'verified_account'
                        CHECK (account_mode IN ('verified_account', 'assumed_single_account')),
  collector_version     TEXT NOT NULL,
  usage_monitor_version TEXT,
  last_seen_at          INTEGER NOT NULL,
  last_sync_status      TEXT NOT NULL DEFAULT 'ok'
                        CHECK (last_sync_status IN ('ok', 'stale_quota', 'schema_warn', 'cli_fallback')),
  last_sync_note        TEXT,
  PRIMARY KEY (member_id, device_id)
);

CREATE INDEX IF NOT EXISTS idx_devices_last_seen
  ON devices (last_seen_at DESC);

-- ----------------------------------------------------------------------------
-- 4. Hourly Device Usage Aggregates (UTC+8 hourly buckets; no cache_write_tokens)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS device_hourly_usage (
  bucket_hour       TEXT NOT NULL,     -- 'YYYY-MM-DD HH:00' (Asia/Shanghai)
  bucket_start_ms   INTEGER NOT NULL,  -- UTC epoch ms of hour start (divisible by 3600000)
  report_date       TEXT NOT NULL,     -- 'YYYY-MM-DD' (Asia/Shanghai)
  member_id         TEXT NOT NULL REFERENCES members(member_id) ON DELETE CASCADE,
  device_id         TEXT NOT NULL,
  calls             INTEGER NOT NULL DEFAULT 0 CHECK (calls >= 0),
  sessions          INTEGER NOT NULL DEFAULT 0 CHECK (sessions >= 0),
  input_tokens      INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  cache_read_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0),
  output_tokens     INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  thinking_tokens   INTEGER NOT NULL DEFAULT 0 CHECK (thinking_tokens >= 0),
  total_tokens      INTEGER NOT NULL DEFAULT 0 CHECK (total_tokens >= 0),
  cost_usd          REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
  saved_cost_usd    REAL NOT NULL DEFAULT 0 CHECK (saved_cost_usd >= 0),
  unpriced_calls    INTEGER NOT NULL DEFAULT 0 CHECK (unpriced_calls >= 0),
  updated_at        INTEGER NOT NULL,
  PRIMARY KEY (bucket_start_ms, member_id, device_id)
);

CREATE INDEX IF NOT EXISTS idx_hourly_usage_date_member
  ON device_hourly_usage (report_date, member_id);

CREATE INDEX IF NOT EXISTS idx_hourly_usage_member_bucket
  ON device_hourly_usage (member_id, bucket_start_ms);

-- ----------------------------------------------------------------------------
-- 5. Hourly Per-Model Usage Aggregates (Tagged with pool_key for pool slicing)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS device_hourly_models (
  bucket_hour       TEXT NOT NULL,     -- 'YYYY-MM-DD HH:00' (Asia/Shanghai)
  bucket_start_ms   INTEGER NOT NULL,  -- UTC epoch ms of hour start
  report_date       TEXT NOT NULL,     -- 'YYYY-MM-DD' (Asia/Shanghai)
  member_id         TEXT NOT NULL REFERENCES members(member_id) ON DELETE CASCADE,
  device_id         TEXT NOT NULL,
  model_id          TEXT NOT NULL,     -- Canonical model key (e.g. 'claude-sonnet-4-6')
  model_short       TEXT NOT NULL,     -- Display short name (e.g. 'sonnet')
  pool_key          TEXT NOT NULL CHECK (pool_key IN ('gemini', 'claude_gpt', 'other')),
  calls             INTEGER NOT NULL DEFAULT 0 CHECK (calls >= 0),
  input_tokens      INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  cache_read_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0),
  output_tokens     INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  thinking_tokens   INTEGER NOT NULL DEFAULT 0 CHECK (thinking_tokens >= 0),
  total_tokens      INTEGER NOT NULL DEFAULT 0 CHECK (total_tokens >= 0),
  cost_usd          REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
  saved_cost_usd    REAL NOT NULL DEFAULT 0 CHECK (saved_cost_usd >= 0),
  unpriced_calls    INTEGER NOT NULL DEFAULT 0 CHECK (unpriced_calls >= 0),
  updated_at        INTEGER NOT NULL,
  PRIMARY KEY (bucket_start_ms, member_id, device_id, model_id)
);

CREATE INDEX IF NOT EXISTS idx_hourly_models_pool_bucket
  ON device_hourly_models (pool_key, bucket_start_ms);

CREATE INDEX IF NOT EXISTS idx_hourly_models_date_member
  ON device_hourly_models (report_date, member_id);

CREATE INDEX IF NOT EXISTS idx_hourly_models_model_bucket
  ON device_hourly_models (model_id, bucket_start_ms);

-- ----------------------------------------------------------------------------
-- 6. Per-Member Raw Quota Snapshots (Monotonic by observed_at_ms per member)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS member_quota_snapshots (
  member_id            TEXT NOT NULL REFERENCES members(member_id) ON DELETE CASCADE,
  pool_key             TEXT NOT NULL CHECK (pool_key IN ('gemini', 'claude_gpt')),
  pool_family          TEXT NOT NULL,  -- 'Gemini' | 'Claude & GPT'
  remaining_5h_pct     REAL CHECK (remaining_5h_pct IS NULL OR (remaining_5h_pct >= 0 AND remaining_5h_pct <= 100)),
  reset_5h_ms          INTEGER,
  remaining_weekly_pct REAL CHECK (remaining_weekly_pct IS NULL OR (remaining_weekly_pct >= 0 AND remaining_weekly_pct <= 100)),
  reset_weekly_ms      INTEGER,
  tier_id              TEXT,
  tier_name            TEXT,
  tier_multiplier      REAL,
  plan_name            TEXT,
  is_stale             INTEGER NOT NULL DEFAULT 0 CHECK (is_stale IN (0, 1)),
  observed_at_ms       INTEGER NOT NULL,
  reported_by_device   TEXT NOT NULL,
  updated_at           INTEGER NOT NULL,
  PRIMARY KEY (member_id, pool_key)
);

-- ----------------------------------------------------------------------------
-- 7. Authoritative Shared Family Quota State (Monotonic across all members)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS shared_quota_state (
  pool_key             TEXT PRIMARY KEY CHECK (pool_key IN ('gemini', 'claude_gpt')),
  pool_family          TEXT NOT NULL,  -- 'Gemini' | 'Claude & GPT'
  remaining_5h_pct     REAL CHECK (remaining_5h_pct IS NULL OR (remaining_5h_pct >= 0 AND remaining_5h_pct <= 100)),
  reset_5h_ms          INTEGER,
  remaining_weekly_pct REAL CHECK (remaining_weekly_pct IS NULL OR (remaining_weekly_pct >= 0 AND remaining_weekly_pct <= 100)),
  reset_weekly_ms      INTEGER,
  tier_id              TEXT,
  tier_name            TEXT,
  tier_multiplier      REAL,
  plan_name            TEXT,
  is_stale             INTEGER NOT NULL DEFAULT 0 CHECK (is_stale IN (0, 1)),
  observed_at_ms       INTEGER NOT NULL,
  reported_by_member   TEXT NOT NULL REFERENCES members(member_id),
  reported_by_device   TEXT NOT NULL,
  updated_at           INTEGER NOT NULL
);

-- ----------------------------------------------------------------------------
-- 8. Quota Weekly Cycles Ledger (Shared group-level default + optional member)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS quota_cycles (
  cycle_id            INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_type          TEXT NOT NULL DEFAULT 'shared' CHECK (scope_type IN ('shared', 'member')),
  member_id           TEXT NOT NULL DEFAULT '__shared__', -- '__shared__' when scope_type = 'shared'
  pool_key            TEXT NOT NULL CHECK (pool_key IN ('gemini', 'claude_gpt')),
  cycle_number        INTEGER NOT NULL DEFAULT 1 CHECK (cycle_number >= 1),
  cycle_start_ms      INTEGER NOT NULL,
  expected_reset_ms   INTEGER,
  cycle_end_ms        INTEGER,         -- NULL = currently active cycle
  open_reason         TEXT NOT NULL CHECK (open_reason IN (
                        'activation',
                        'scheduled_reset',
                        'bonus_early_reset',
                        'manual_reset'
                      )),
  prev_remaining_pct  REAL,
  new_remaining_pct   REAL,
  triggered_by_member   TEXT,            -- member_id or 'viewer' for manual UI action
  note                  TEXT,
  weights_snapshot_json TEXT,            -- JSON map { series_key: effective_multiplier } frozen on cycle close
  created_at            INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cycles_lookup
  ON quota_cycles (scope_type, member_id, pool_key, cycle_start_ms DESC);

-- Guarantee at most ONE active (open) cycle per (scope_type, member_id, pool_key)
CREATE UNIQUE INDEX IF NOT EXISTS idx_cycles_one_active
  ON quota_cycles (scope_type, member_id, pool_key)
  WHERE cycle_end_ms IS NULL;

-- Seed Cycle #1 at 20x activation cutoff (2026-12-10T00:00:00+08:00 = 1796832000000)
-- Safe to re-run: partial unique index idx_cycles_one_active prevents duplicates.
INSERT OR IGNORE INTO quota_cycles (
  scope_type, member_id, pool_key, cycle_number,
  cycle_start_ms, expected_reset_ms, cycle_end_ms,
  open_reason, note, created_at
) VALUES
  ('shared', '__shared__', 'gemini',     1, 1796832000000, NULL, NULL, 'activation', '20x 家庭组激活起算', 1796832000000),
  ('shared', '__shared__', 'claude_gpt', 1, 1796832000000, NULL, NULL, 'activation', '20x 家庭组激活起算', 1796832000000);

-- ----------------------------------------------------------------------------
-- 9. Pool Capacity State (Default baseline + Auto-calibrated + Manual override)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS pool_capacity_state (
  pool_key                    TEXT PRIMARY KEY CHECK (pool_key IN ('gemini', 'claude_gpt')),
  default_eq_full_5h_usd      REAL NOT NULL,
  default_eq_full_weekly_usd  REAL NOT NULL,
  auto_eq_full_5h_usd         REAL,
  auto_eq_full_weekly_usd     REAL,
  auto_source_5h              TEXT,
  auto_source_weekly          TEXT,
  auto_samples_5h             INTEGER NOT NULL DEFAULT 0,
  auto_samples_weekly         INTEGER NOT NULL DEFAULT 0,
  auto_observed_at_ms         INTEGER NOT NULL DEFAULT 0,
  auto_reported_by            TEXT,
  override_eq_full_5h_usd     REAL,
  override_eq_full_weekly_usd REAL,
  updated_at                  INTEGER NOT NULL
);

INSERT OR IGNORE INTO pool_capacity_state (
  pool_key, default_eq_full_5h_usd, default_eq_full_weekly_usd, updated_at
) VALUES
  ('gemini',     600,  2400, 1796832000000),
  ('claude_gpt', 24.6, 49.1, 1796832000000);

-- ----------------------------------------------------------------------------
-- 10. Per-Device Model Quota Multipliers (Raw calibrated observations)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS device_model_multipliers (
  pool_key       TEXT NOT NULL CHECK (pool_key IN ('gemini', 'claude_gpt')),
  series_key     TEXT NOT NULL,
  member_id      TEXT NOT NULL REFERENCES members(member_id) ON DELETE CASCADE,
  device_id      TEXT NOT NULL,
  model_label    TEXT NOT NULL,
  multiplier     REAL NOT NULL CHECK (multiplier >= 0.1 AND multiplier <= 20),
  samples        INTEGER NOT NULL DEFAULT 0 CHECK (samples >= 0),
  observed_at_ms INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (pool_key, series_key, member_id, device_id)
);

CREATE INDEX IF NOT EXISTS idx_device_model_multipliers_pool_obs
  ON device_model_multipliers (pool_key, observed_at_ms DESC);

-- ----------------------------------------------------------------------------
-- 11. Group Model Quota Weights (Cross-device median + optional admin override)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS model_quota_weights (
  pool_key            TEXT NOT NULL CHECK (pool_key IN ('gemini', 'claude_gpt')),
  series_key          TEXT NOT NULL,
  model_label         TEXT NOT NULL,
  auto_multiplier     REAL CHECK (auto_multiplier IS NULL OR (auto_multiplier >= 0.1 AND auto_multiplier <= 20)),
  auto_samples        INTEGER NOT NULL DEFAULT 0,
  auto_device_count   INTEGER NOT NULL DEFAULT 0,
  auto_observed_at_ms INTEGER NOT NULL DEFAULT 0,
  override_multiplier REAL CHECK (override_multiplier IS NULL OR (override_multiplier >= 0.1 AND override_multiplier <= 20)),
  updated_at          INTEGER NOT NULL,
  PRIMARY KEY (pool_key, series_key)
);
