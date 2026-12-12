-- ============================================================================
-- Migration 002: Member Quota Shares & Pool Capacity State (v1.1)
-- Safe to run against live production D1 initialized with schema v1.
-- ============================================================================

ALTER TABLE members ADD COLUMN quota_shares REAL NOT NULL DEFAULT 5;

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
