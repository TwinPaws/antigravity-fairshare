-- ============================================================================
-- Migration 003: Per-Model Quota Multipliers & Cycle Weight Snapshots (v1.4)
-- Safe to run against live production D1 initialized with schema v1.1+.
-- ============================================================================

ALTER TABLE quota_cycles ADD COLUMN weights_snapshot_json TEXT;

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
