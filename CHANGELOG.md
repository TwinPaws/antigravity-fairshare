# Changelog & Roadmap

All notable changes to **Antigravity Family Group Quota Monitor** are documented in this file.

---

## [v1.4.1] — 2026-12-15

### Added
- **Interactive Background Auto-Update Toggle in Updaters (`Windows一键更新.bat`, `scripts/update-windows.ps1`, `scripts/update-unix.sh`)**:
  - Adds a one-key interactive prompt to enable or disable background silent auto-updates without editing `collector/config.json`. Automatically reads `/api/v1/health` to bind `autoUpdateRepo` (`owner/repo`) from `release_download_url` and protects an enabled configuration against accidental bare Enter keypresses.
- **Default-On Auto-Update in Setup Wizards & Admin Config Templates (`scripts/install-{windows.ps1,macos.sh,linux.sh}`, `backends/cloudflare-worker/src/admin.js`)**:
  - Adds Step 5/5 to the Windows, macOS, and Linux first-time setup wizards with Enter defaulting to enabled (`autoUpdate: true`) and automatic GitHub repository binding.
  - Admin Panel generated member `config.json` (on member creation and token rotation) now includes `autoUpdate: true` and auto-detected `autoUpdateRepo` parsed from the configured GitHub `release_download_url` (`null` when unset or non-GitHub).

---

## [v1.4.0] — 2026-12-14

### Added
- **Automatic Model Quota Multiplier Sync & Cycle Weight Snapshots**:
  - **Collector (`collector/lib/quota.mjs`, `collector/lib/pricing.mjs`)**: Extracts `models[].multiplier` from `cli-status-snapshot.json` into `rate_estimate.model_multipliers` (requiring at least 2 valid finite entries and `samples >= 5`). When `rateEstimate.models` is present, pool-level `eq_full_5h_usd` and `eq_full_weekly_usd` are calibrated exclusively from `1×` baseline rows (`|multiplier - 1| <= 0.05`) instead of fluctuating with the last-used model. Shared canonical `resolveModelSeriesKey` normalization aligns display labels and model IDs across collector and backend.
  - **Backend & D1 (`backends/cloudflare-worker/migrations/003_model_quota_weights.sql`, `src/ingest.js`, `src/dashboard.js`, `src/cycles.js`, `src/admin.js`)**: Stores per-device multiplier observations in `device_model_multipliers`, computes cross-device 7-day medians into `model_quota_weights` with optional admin override (`PUT /api/v1/admin/model-weights`), freezes per-pool weights into `quota_cycles.weights_snapshot_json` on cycle close (cleared on `POST /api/v1/cycles/undo`), and preserves unmultiplied `1×` raw API list cost in `device_hourly_models.cost_usd`.
  - **Dashboard Dual-Metric Display & Partial-Range Fix (`backends/cloudflare-worker/public/`)**: Displays both quota-equivalent cost (`quota_cost_usd`) and raw `1×` API list cost (`raw_api_cost_usd`), adds per-model multiplier overrides in the Admin Panel, and nulls mismatched official/unattributed pool percentages on partial calendar ranges (`today` / `7d` / `30d`, `is_partial_range: true`).
- **Release Package SHA-256 Verification & Opt-In Background Auto-Update**:
  - **Backend (`app_settings`, `/api/v1/health`, `/api/v1/dashboard/summary`, `/api/v1/admin/overview`, `PUT /api/v1/admin/settings`, Admin Panel)**: Adds optional `release_sha256` (normalized lowercase 64-hex, zero D1 schema migration) and auto-advances the `latest_collector_version` floor to the deployed Worker version.
  - **Cross-Platform Updaters (`scripts/update-windows.ps1`, `scripts/update-unix.sh`)**: Adds `-ExpectedSha256` / `--expected-sha256` pre-extraction SHA-256 verification (automatically applying `health.release_sha256` when using the server-configured release URL) and `-AllowedRepo` / `--allowed-repo` GitHub repository pinning; aborts before extraction on any hash or repository mismatch.
  - **Collector Opt-In Auto-Update (`collector/lib/auto-update.mjs`, `collector/lib/config.mjs`, `collector/bin/agy-family-collect.mjs`)**: Adds opt-in `autoUpdate` (default `false`) and optional `autoUpdateRepo` pinning; runs after a successful `--once` sync before lock release behind 7 safety gates (`.git` clone protection, HTTPS-only URL, mandatory valid `release_sha256`, optional repo pinning, and 6-hour per-version failure cooldown persisted in `state.json`).
  - **Client Packaging (`scripts/pack-client.ps1`)**: Updates default `-Version` to `v1.4.0`, computes SHA-256 after the Unix Central Directory patch, writes `<pkgName>.zip.sha256` (UTF-8 without BOM), and prints `[ OK ] SHA-256: <hex>`.

---

## [v1.3.1] — 2026-12-14

### Fixed
- **Tiered & Effort-Suffixed Model Pricing Fallback (`collector/lib/pricing.mjs`)**: Added `-tiered` infix stripping (e.g., `gemini-4-hydrogen-tiered-high` → `gemini-4-hydrogen-high`, `gemini-4-hydrogen-tiered-xhigh` → `gemini-4-hydrogen-xhigh`) and reasoning effort suffix fallback (`-(xhigh|high|medium|low|minimal)`) in `lookupCandidate()`, eliminating `unpriced_calls` on `MODEL_PLACEHOLDER_M530` / `MODEL_PLACEHOLDER_M531` and future tiered model variants when upstream `pricing-catalog.json` omits combined keys.

---

## [v1.3.0] — 2026-12-12

### Added
- **Dashboard Update Notification Badge (`⬆️ 有新版 vX.Y.Z`)**:
  - Extended `app_settings` (no D1 schema migration required) and `/api/v1/health`, `/api/v1/dashboard/summary` (`meta`), `/api/v1/admin/overview`, and `PUT /api/v1/admin/settings` with `latest_collector_version` (SemVer) and optional `release_download_url` (`https://` URL).
  - Admin Panel「系统设置」tab now allows admins to publish the latest collector version and GitHub Releases / `.zip` download URL.
  - Device Sync Health cards automatically compare each device's `collector_version` against `latest_collector_version` and display an amber `⬆️ 有新版 vX.Y.Z` badge (clickable if `release_download_url` is configured) on outdated devices.
- **One-Click Member Self-Updater (`Windows一键更新.bat` / `scripts/update-windows.ps1` / `scripts/update-unix.sh`)**:
  - Supports both Git-clone installs (`git fetch --tags && git pull --ff-only` with dirty-tree protection) and ZIP-release installs (queries `/api/v1/health`, resolves GitHub Releases API `agy-family-client-*.zip` asset or direct `.zip` link, verifies extracted archive, and whitelist-copies only code files while **strictly preserving `collector/config.json` and `collector/state.json`**).
  - Automatically runs `doctor` and 1 quick `--once --jitter 0` sync after updating so the Dashboard immediately reflects the new `collector_version` and clears the update badge.
  - Updated `scripts/pack-client.ps1` to bundle `Windows一键更新.bat` and cross-platform update scripts in member client releases.

### Security & Reliability Hardening
> **Admin Upgrade Notice**: Due to role-split session cookie signing keys (`FIX-01`), existing admin browser sessions will need to log in once after deploying this update (viewer sessions and legacy v1 viewer cookies remain valid without re-login).

- **Role-Split Session Cookie Signing (`src/auth.js`)**: Separated HMAC signing keys for `admin` (`SHA-256("session-admin:" + FAMILY_ADMIN_TOKEN + ":" + (SESSION_SIGNING_SECRET || ""))`) vs `viewer`/v1 cookies so read-only viewers cannot forge admin sessions and rotating `FAMILY_ADMIN_TOKEN` immediately invalidates old admin cookies.
- **Ingest Clock-Skew, Staleness & Validation Hardening (`src/ingest.js`, `src/utils.js`)**: Added `±15m` clock-skew bounds (rejecting future hourly buckets with `400`, ignoring `>now+15m` quota snapshots with `quota_ignored_reason: "future_observed_at"`, clamping `(now, now+15m]` to `nowMs`), server-side staleness recomputation (`>6h`), self-healing of future-timestamp DB rows, `Number.isSafeInteger` checks, trim-before-dedup on `model_id`, server-derived `pool_family`, `reset_*_ms: 0 -> null` normalization, member stale-overwrite protection, and `eq_full_weekly_usd >= eq_full_5h_usd` auto-calibration guard.
- **Closed Cycle & Tracking Cutoff Integrity (`src/dashboard.js`, `src/admin.js`)**: Nulled live `official_used_pct` / `official_remaining_pct` / `unattributed_used_pct` when viewing historical closed cycles, and blocked `tracking_start_ms` updates that would invert a closed Cycle #1 (`409 CONFLICT`).
- **Collector Anti-Contamination, SQLite Resilience, PII & Clamping (`collector/`)**: Hardened `extractCliStatusRateEstimates` against non-allowed `activeConversation.email`, switch-back races, and `>2%` pool mismatches; rethrew transient SQLite lock errors in `readSchemaVersion` for automatic snapshot fallback, cleaned up failed temp dirs, and stopped copying `-shm`; expanded `LOCAL_PATH_PATTERN` and added token/homedir to `forbiddenStrings`; clamped string/timestamp limits and skipped undated Shape-2 `cli-fallback` cumulative totals; added `[WARN] insecure_endpoint` for non-loopback `http://` endpoints.
- **Cross-Platform Packaging, Self-Update & Installer Hardening (`scripts/`, `Windows一键*.bat`, `.gitattributes`)**: Replaced `Compress-Archive` in `pack-client.ps1` with `ZipArchive` (POSIX `/` separators, UTF-8 names, Unix `0755` on `*.sh`, strict version validation); eliminated self-update script corruption via single-line `& exit /b` in `.bat`, `*.bat text eol=crlf` in `.gitattributes`, `main "$@"; exit $?` + atomic `mv -f` in `update-unix.sh`, and writing `collector/package.json` last; enforced `https://`-only no-userinfo URLs, curl `--proto '=https' --proto-redir '=https' --`, ZIP `PK` magic verification, downgrade refusal, config proxy forwarding, and non-interactive `--endpoint` enforcement across all installers.

---

## [v1.2.0] — 2026-12-12

### Changed
- **Full-Width Symmetric Quota Allocation Dashboard**:
  - Removed the redundant 「成员贡献排行」 card (which previously mixed Gemini and Claude USD across ~50x different pool capacities) and expanded **「本周期成员额度占比」** to full-width 2-column symmetry (`Gemini` left, `Claude & GPT` right).
  - Replaced static bars with an **interactive counter-clockwise SVG Donut** paired with a **zero-occlusion in-place right detail slot** and a **normalized `0%–150%` Red-Line Bullet Chart** (`80%` warning line + `100%` quota red line) with bidirectional hover/focus/tap highlighting.
  - Refined pool header and donut center copy to **`整池已用`** for clearer family-group readability.
- **Admin Settings Sync**:
  - Updating `tracking_start_ms` via `PUT /api/v1/admin/settings` now automatically syncs Cycle #1 (`activation`) `cycle_start_ms` in D1.
- **Generic Open-Source Defaults**:
  - Replaced deployment-specific domain references in public source/docs/templates with generic `https://quota.example.com`; interactive Windows/macOS/Linux installers now prompt for the family dashboard endpoint on first-time setup.

---

## [v1.1.0] — 2026-12-12

### Added
- **Per-Pool Quota Allocation & Over-Quota Tracking (`5x / 5x / 10x`)**:
  - Replaced the Dashboard trend chart with **「本周期成员额度占比」**, independently tracking `Gemini` (`~$2,400/wk`) and `Claude & GPT` (`~$49/wk`) pools with 100% segmented pool bars (including grey unattributed/unsynced gap) and per-member budget progress bars (`80%` amber warning, `>100%` red over-quota alert).
  - Added additive D1 migration `backends/cloudflare-worker/migrations/002_quota_shares_and_admin.sql` (`members.quota_shares` + `pool_capacity_state` table).
- **Auto-Calibrated Pool Capacities with Anti-Contamination Guard**:
  - Collector forwards calibrated `rate_estimate` (`eq_full_5h_usd`, `eq_full_weekly_usd`) from `cli-status-snapshot.json` strictly when the latest updated account in `account_quota_history.json` belongs to `allowedAccounts`.
- **2-Tier Role Auth (`viewer` vs `admin`) & Web Admin Panel**:
  - Added `FAMILY_ADMIN_TOKEN` alongside read-only `FAMILY_VIEWER_TOKEN`, signed v2 session cookies, and `requireAdmin` (`403`) guards on cycle reset/undo and `/api/v1/admin/*`.
  - Added `[⚙️ 家庭管理]` modal (admin-only): 1-click `[5x] [10x] [20x]` weight presets + stepper with live % / USD preview, member create/edit/toggle/token-rotate (one-time copyable `config.json`), pool capacity override / restore-auto, and tracking cutoff settings.
- **Public GitHub Zero-Friction Onboarding & Workspace Decoupling**:
  - Added root `Windows一键安装.bat`, `Windows一键自检.bat`, `Windows一键卸载.bat` + interactive email-discovery setup wizards for Windows/macOS/Linux.
  - Added `wrangler.example.toml` and hardened `.gitignore` for public repository safety.

### Verified
- Collector unit tests: **22/22 pass**
- Cloudflare Worker + D1 integration tests: **16/16 pass**
- Frontend self-test (viewer/admin × 375px/1440px): **54/54 pass**

---

## [v1.0.0] — 2026-12-11

### Added
- Clean-room, zero-dependency Node 22.5+ ESM collector (`collector/`) reading `usage-monitor` `trajectory_store.sqlite` (`schema_version="1"`) strictly read-only with per-account + per-step `[19]` filtering, `flags & 128` skip, `pricing-catalog.json` pricing, UTC+8 hourly bucketing, PII allowlist (`assertNoPiiLeak`), proxy support, and `agy-family-doctor.mjs`.
- Cloudflare Worker + D1 backend (`backends/cloudflare-worker/`) with hourly ingest, group-level shared-pool `quota_cycles` (scheduled reset + `bonus_early_reset` detection + manual reset/undo), `manage-members.mjs` CLI, and zero-CDN responsive single-page Dashboard (`public/`).
- Cross-platform silent installers (`scripts/install-{windows.ps1,macos.sh,linux.sh}`, `scripts/colab-setup.sh`) and `docs/protocol-v1.md` + `docs/member-setup.md`.

---

## Roadmap (Planned / Extension Points)

- **v2.0 — Quota Threshold & Over-Share Push Alerts** *(hook already reserved)*:
  - Implement `afterIngestHook(env, ctx, summary)` in `backends/cloudflare-worker/src/ingest.js` to send Feishu / WeChat / Telegram webhook notifications when a shared pool drops below 20% or a member crosses 80% / 100% of their allocated share (with cooldown deduplication).
- **v2.1 — Historical Cycle Comparison**:
  - Side-by-side comparison across past weekly quota cycles (total burn per pool, member adherence over time, bonus-reset timeline).
- **v2.2 — Multi-Pool Custom Share Ratios (Optional)**:
  - Allow independent `quota_shares` per pool if a family group ever wants different splits for `Gemini` vs `Claude & GPT`.
