# Antigravity Family Quota Monitor — Protocol & Contract Specification (v1)

> **Status**: Frozen (v1 + v1.1–v1.4 Extensions — see Sections 6–8 for Dual-Role Auth, Quota Allocation, Release SHA-256 Verification & Model Quota Multipliers)  
> **Production Endpoint**: `https://quota.example.com` (Cloudflare Workers + D1)  
> **Local Dev Endpoint**: `http://127.0.0.1:8787` (`wrangler dev --local`)  
> **Schema Reference**: [`backends/cloudflare-worker/schema.sql`](../backends/cloudflare-worker/schema.sql) & [`migrations/002_quota_shares_and_admin.sql`](../backends/cloudflare-worker/migrations/002_quota_shares_and_admin.sql)

This document is the single source of truth shared by `collector/`, `backends/cloudflare-worker/`, `backends/cloudflare-worker/public/`, and `scripts/`. All parallel implementations MUST adhere strictly to the field names, types, invariants, and HTTP semantics defined below.

---

## 1. Global Constants & Invariants

| Constant | Value | Notes |
| :--- | :--- | :--- |
| `SCHEMA_VERSION` | `1` | Sent as `schema_version: 1` in ingest payloads |
| `GROUP_TIMEZONE` | `"Asia/Shanghai"` | Fixed `UTC+8` (no DST); all `bucket_hour` and `report_date` strings use `UTC+8` |
| `DEFAULT_TRACKING_START_MS` | `1796832000000` | `2026-12-10T00:00:00+08:00` (`2026-12-09T16:00:00.000Z`), 20x family activation cutoff |
| `DEFAULT_POOL_MODE` | `"shared"` | Supported values: `"shared"` \| `"per_member"` |
| `QUOTA_POOL_KEYS` | `"gemini"`, `"claude_gpt"` | Display names: `"Gemini"`, `"Claude & GPT"` |
| `MODEL_POOL_KEYS` | `"gemini"`, `"claude_gpt"`, `"other"` | Used in `device_hourly_models.pool_key` |
| `QUOTA_STALE_MS` | `21600000` (`6h`) | Snapshot considered stale if `now - observed_at_ms > 6h` |
| `AUTH_COOKIE_NAME` | `"agy_family_session"` | HMAC-SHA256 signed `HttpOnly` cookie, `Max-Age=2592000` (30d) |

### 1.1 Group & Quota Pool Semantics
- The family group consists of **3 members**, each signing into Antigravity with their **own independent Google email** while sharing **one 20x family quota pool** (`Gemini` and `Claude & GPT`, each with 5h + weekly windows).
- The backend **always** stores:
  1. Per-member latest quota observations in `member_quota_snapshots` (monotonic per `(member_id, pool_key)`).
  2. Authoritative family-wide shared quota state in `shared_quota_state` (monotonic across **all** members by `observed_at_ms`, preferring fresh `is_stale = 0` over stale observations).
  3. Explicit weekly cycle boundaries in `quota_cycles` (default `scope_type = 'shared'`, `member_id = '__shared__'`, keyed by `pool_key`; also supports `scope_type = 'member'` when `pool_mode = 'per_member'`).

### 1.2 Hourly Bucket Invariants (`UTC+8`)
- Every timestamp `tMs` is bucketed to `Asia/Shanghai` (`UTC+8`):
  - `UTC8_OFFSET_MS = 8 * 3600 * 1000` (`28800000`)
  - `bucket_start_ms = Math.floor(tMs / 3600000) * 3600000` (exact UTC epoch ms of the hour start; note `UTC+8` is an integer-hour offset so UTC hour boundaries and `UTC+8` hour boundaries are identical!)
  - Let `d = new Date(bucket_start_ms + 28800000)`:
    - `report_date = "${YYYY}-${MM}-${DD}"` (using UTC getters on `d`)
    - `bucket_hour = "${YYYY}-${MM}-${DD} ${HH}:00"` (using UTC getters on `d`)
- **Accounting invariant**: Every billable step maps to exactly one `(bucket_start_ms, model_id, pool_key)`. Therefore, for any `(bucket_start_ms, member_id, device_id)`:
  - `device_hourly_usage.{calls, input_tokens, cache_read_tokens, output_tokens, thinking_tokens, total_tokens, cost_usd, saved_cost_usd, unpriced_calls}` MUST equal the sum of the corresponding columns across all `models` in that hour.
  - `device_hourly_usage.sessions` is the deduplicated count of distinct `cascade_id` conversations that had ≥1 billable step in that hour.
- **No `cache_write_tokens`**: `usage-monitor` SQLite schema v1 does not store separate cache-write tokens. Do NOT include `cache_write_tokens` anywhere in v1 payloads or DB columns.

### 1.3 Strict Privacy / PII Redaction Policy
- **Allowed in outbound HTTP payloads**: numeric counters, canonical model IDs/short names, `pool_key`, quota percentages & reset timestamps, `device_id`, user-chosen `device_label`, `os`, `is_ephemeral`, `account_mode`, and version strings.
- **FORBIDDEN in outbound HTTP payloads** (MUST NEVER leave the member's machine):
  - Raw Google email addresses (whitelist matching happens strictly locally; never transmit emails!)
  - Prompts, model responses, tool outputs, code snippets, conversation titles, `cascade_id` UUIDs
  - Workspace paths, file paths, local OS usernames, raw machine hostnames

---

## 2. Local Data Extraction Contract (`usage-monitor` v1.6.x)

The local collector runs on **Node.js >= 22.5** (pure ESM, **0 npm dependencies**, built-in `node:sqlite`) and reads `usage-monitor` artifacts **strictly read-only**. It NEVER imports `usage-monitor`'s internal `.mjs` modules and NEVER modifies host binaries or plugin files.

### 2.1 Cross-Platform Path Discovery
1. Base Gemini directory `geminiBase`: `process.env.ANTIGRAVITY_GEMINI_DIR || path.join(os.homedir(), '.gemini')`.
2. Plugin directory: `config.pluginDir || path.join(geminiBase, 'config', 'plugins', 'usage-monitor')`.
3. Sidecar data directory (`dataDir`): first existing directory containing `trajectory_store.sqlite` (or `account_quota_history.json`) in order:
   1. `config.dataDir` or `process.env.USAGE_MONITOR_DATA_DIR`
   2. `<geminiBase>/antigravity/sidecar_data/usage-monitor/panel/data`
   3. `<geminiBase>/antigravity/sidecar_data/usage-monitor/data`
   4. `<geminiBase>/antigravity-ide/sidecar_data/usage-monitor/panel/data`
   5. `<geminiBase>/antigravity-cli/sidecar_data/usage-monitor/panel/data`

### 2.2 SQLite Read-Only Contract (`trajectory_store.sqlite`)
1. **Safe Open**:
   - Standard local disk: open via `new DatabaseSync(dbPath, { readOnly: true })` and close immediately after query.
   - Network / FUSE mounts (e.g. Google Drive on Colab) or `SQLITE_BUSY`: copy `trajectory_store.sqlite` (plus `-wal` and `-shm` if present) to an isolated temp dir under `os.tmpdir()`, open read-only, then remove the temp copies in `finally`.
2. **Schema Canary Check**:
   - Read `SELECT key, value FROM ledger_meta WHERE key = 'schema_version'`.
   - MUST equal `"1"`. If missing or different, abort usage extraction cleanly (or report `last_sync_status = "schema_warn"` with empty `hourly: []` so corrupt numbers are never uploaded).
3. **Tables Read**:
   - `conversations (cascade_id, meta_json, updated_at_ms)` — parse `JSON.parse(meta_json).accountName` as `convAccount`.
   - `steps (cascade_id, pos, accounting_json)` — parse `JSON.parse(accounting_json)` as 21-slot tuple `t[0..20]`.
   - *Optimization*: Only scan conversations where `updated_at_ms >= windowStartMs - 86400000` (1-day safety margin) when doing rolling syncs; scan all when `--backfill all`.
4. **`steps.accounting_json` 21-Slot Tuple (`t[0..20]`)**:

| Index | Field | Type | Collector Usage |
| :---: | :--- | :--- | :--- |
| `0` | `stepIndex` | `number` | Informational |
| `1` | `createdAtMs` | `number` | Base timestamp for billing time |
| `2` | `flags` | `number` | Bitmask: `1=COMPACTION`, `2=IMAGE_GEN`, `4=COMPLETE`, `8=SPEED_ELIGIBLE`, `16=VISIBLE_TEXT`, `32=TOOL_CALLS`, `64=REVERTED`, `128=FAILED_ATTEMPT` |
| `3` | `modelKey` | `string\|null` | Primary model identifier |
| `4` | `responseModel` | `string\|null` | Fallback model identifier |
| `5` | `apiProvider` | `string\|null` | Optional fallback hint for pool classification |
| `6` | `modelDisplayName` | `string\|null` | Display fallback |
| `7` | `modelSource` | `string\|null` | Informational |
| `8` | `modelIdentityVersion` | `number\|null` | Informational |
| `9` | `inputTokens` | `number` | Uncached input tokens (`>= 0`) |
| `10` | `cacheReadTokens` | `number` | Cache read tokens (`>= 0`) |
| `11` | `outputTokens` | `number` | Total output tokens (**already includes `thinkingTokens`**) |
| `12` | `thinkingTokens` | `number` | Subset of `outputTokens` |
| `13` | `responseTokens` | `number` | `outputTokens - thinkingTokens` |
| `14` | `totalDurationSec` | `number` | Used for billing timestamp offset |
| `15` | `totalTokPerSec` | `number\|null` | Not uploaded in v1 |
| `16` | `nativeTtftSec` | `number\|null` | Not uploaded in v1 |
| `17` | `speedReason` | `string\|null` | Not uploaded in v1 |
| `18` | `measurementVersion` | `number\|null` | Not uploaded in v1 |
| `19` | `accountName` | `string\|null` | Per-step owner email override (`null` -> inherit `convAccount`) |
| `20` | `anomaly` | `string\|null` | Not uploaded in v1 |

5. **Step Filtering & Billing Rules**:
   - **Skip failed attempts**: if `(t[2] & 128) !== 0`, skip step completely.
   - **Account whitelist filter**:
     - `owner = normalizeEmail(t[19] || convAccount)` (`String(v || '').trim().toLowerCase()`).
     - Match against `allowedAccounts` (normalized lowercase array from config/env).
     - If `owner` is empty or NOT in `allowedAccounts`, skip step! (Personal Google accounts are excluded with 100% precision.)
   - **Billing timestamp** (matches `usage-monitor` `resolveStepQuotaBillingMs`):
     - `durSec = Number.isFinite(t[14]) && t[14] > 0 ? Math.min(t[14], 600) : 0`
     - `billingMs = t[1] + Math.round(durSec * 1000)`
   - **Window & Cutoff Filter**:
     - Exclude steps with `billingMs < effectiveMinMs` (where `effectiveMinMs = Math.max(windowStartMs, config.minTimestampMs || 0)`).
   - **Tokens**:
     - `inputTokens = nonNegInt(t[9])`
     - `cacheReadTokens = nonNegInt(t[10])`
     - `outputTokens = nonNegInt(t[11])`
     - `thinkingTokens = Math.min(nonNegInt(t[12]), outputTokens)`
     - `totalTokens = inputTokens + cacheReadTokens + outputTokens`

### 2.3 Pricing & Model Pool Resolution
1. **Catalog Source**:
   - Load `<dataDir>/remote_pricing_cache.json` AND `<pluginDir>/pricing-catalog.json`; use whichever valid `schemaVersion === 1` catalog has the newer `updatedAt` (falling back to the other if one is missing).
2. **Model ID Normalization**:
   - Take raw candidate `raw = t[3] || t[4] || ''`.
   - If `catalog.placeholders?.[raw]?.modelId` exists, replace `modelId = catalog.placeholders[raw].modelId`.
   - Normalize lowercase; look up exact `catalog.pricing[modelId]` (fallback: strip `-thinking` / `-preview` / versioned suffix if needed, else unpriced).
   - If still empty, set `modelId = 'unknown'`, `modelShort = t[6] || 'unknown'`.
3. **Phase-Aware Cost Formula**:
   - If `entry = catalog.pricing[modelId]` exists:
     - Resolve effective rate object `rate`: if `Array.isArray(entry.phases)`, find the matching phase where `(!p.from || billingMs >= Date.parse(p.from)) && (!p.until || billingMs < Date.parse(p.until))`; fallback to top-level `entry`.
     - `isImageGen = (t[2] & 2) !== 0`
     - `outRate = (isImageGen && rate.imageOutput > 0) ? rate.imageOutput : rate.output`
     - `costUsd = (inputTokens / 1e6) * rate.input + (cacheReadTokens / 1e6) * rate.cache + (outputTokens / 1e6) * outRate`
     - `savedCostUsd = (cacheReadTokens / 1e6) * Math.max(0, rate.input - rate.cache)`
     - `modelShort = entry.short || modelId`
   - If unpriced: `costUsd = 0`, `savedCostUsd = 0`, increment `unpriced_calls += 1`.
4. **Pool Classification (`pool_key`)**:
   - From `entry.family`:
     - `"Gemini"` -> `"gemini"`
     - `"Claude"` or `"GPT"` -> `"claude_gpt"`
   - Fallback heuristic when unpriced (case-insensitive on `modelId` / `apiProvider`):
     - Matches `/gemini|orchestrator-(carbon|argon|neon)|(^|[^a-z])(carbon|argon|neon|hydrogen|helium|helix)/i` -> `"gemini"`
     - Matches `/claude|opus|sonnet|haiku|fable|gpt|(^|[^a-z])o[134]-|openai|anthropic/i` -> `"claude_gpt"`
     - Otherwise -> `"other"`

### 2.4 Quota Snapshot Extraction (`account_quota_history.json`)
- Read `<dataDir>/account_quota_history.json` (`schemaVersion === 1`).
- Find the matching account entry in `accounts` whose normalized lowercase key is in `allowedAccounts` (if multiple allowed emails exist locally, pick the one with highest `updatedAtMs`).
- Extract per-pool state for canonical pools `"gemini"` (from `"Gemini"` / `poolKey: "gemini"`) and `"claude_gpt"` (from `"Claude & GPT"` / `poolKey: "claude_gpt"` / `"claude-gpt"`):
  - Prefer `latestSnapshot.pools` merged with `pools[label]` for reset timestamps:
    - `remaining_5h_pct`: `remainingPct` (0–100 or `null`)
    - `remaining_weekly_pct`: `weeklyRemainingPct` (0–100 or `null`)
    - `reset_5h_ms`: numeric `reset5hMs` or parsed `Date.parse(resetTime)` or `null`
    - `reset_weekly_ms`: numeric `resetWeeklyMs` or parsed `Date.parse(weeklyResetTime)` or `null`
  - `observed_at_ms`: `Math.max(Number(acct.updatedAtMs) || 0, Date.parse(acct.latestSnapshot?.fetchedAt || '') || 0)`
  - `is_stale`: `observed_at_ms <= 0 || (Date.now() - observed_at_ms) > 21600000`
  - `tier`: `{ tier_id: latestSnapshot?.tierId || null, tier_name: latestSnapshot?.tierName || null, tier_multiplier: latestSnapshot?.tierMultiplier ?? null, plan_name: latestSnapshot?.planName || null }`
  - **`recent_points`** (for pinpointing bonus early resets across offline gaps): from `acct.pools[label].points` (`[[tsMs, rem5hPct, remWeeklyPct], ...]`), include points from the last 24 hours (`tsMs >= now - 86400000`), deduplicated/downsampled to at most 48 points per pool (always preserving endpoints and any point where `remWeeklyPct` jumped upward by `>= 5` + its predecessor, and reserving up to 8 uniform-spacing slots while retaining immediate post-jump follow-up points `i + 1` and sharp downward snap-backs `delta <= -15`).

### 2.5 Rolling Sync Window & Google Colab Dual-Mode

#### Standard Persistent Machines (Windows / macOS / Linux)
- Default scheduler cadence: every **10–15 minutes** with `0–30s` random jitter.
- Rolling sync window:
  - Normal tick: last **7 days + today** (`windowDays = 7`), automatically expanded up to `30` days if local `state.json`'s `lastSuccessAtMs` is older than 5 days (`min(daysSinceLastSync + 2, 30)`).
  - First run / manual CLI flag: `--backfill <N|all>` (default recommended initial setup: `--backfill 30`, bounded by `minTimestampMs` = `1796832000000` so pre-20x data is excluded).
- `is_ephemeral: false`, stable `device_id` generated once and stored in local config.

#### Google Colab (Ubuntu 22.04 / 24.04) Dual-Mode
1. **Mode A — Persistent Google Drive (Recommended when Drive is mounted)**:
   - Mount Drive (`/content/drive/MyDrive/agy-colab/`), export `ANTIGRAVITY_GEMINI_DIR=/content/drive/MyDrive/agy-colab/.gemini` (or symlink `~/.gemini`).
   - Collector copies `trajectory_store.sqlite` (+ `-wal`/`-shm`) to `/tmp` before opening read-only to avoid Drive FUSE SQLite lock errors.
   - Uses stable `device_id` (e.g. `"colab-drive"`), `is_ephemeral: false`.
2. **Mode B — Ephemeral Container (`--ephemeral` or `AGY_FAMILY_DEVICE_MODE=ephemeral`)**:
   - **Per-boot unique `device_id`**: Auto-generated as `colab-<YYYYMMDD>-<6hex>` (cached in `/tmp/agy-family-device-id` for that container's lifetime) with `is_ephemeral: true`, `device_label: "Colab (Ubuntu)"`. Container #2 NEVER overwrites Container #1's hourly rows!
   - **Zero-file Colab Secrets config**: All required settings can be passed via environment variables:
     - `AGY_FAMILY_ENDPOINT` (default `https://quota.example.com`)
     - `AGY_FAMILY_TOKEN` (per-member Bearer token from Colab Secrets)
     - `AGY_FAMILY_ACCOUNTS` (comma-separated family email whitelist)
     - `AGY_FAMILY_DEVICE_MODE=ephemeral`
     - `AGY_FAMILY_DEVICE_LABEL` (optional, default `"Colab (Ubuntu)"`)
     - `AGY_FAMILY_SOURCE=auto|sqlite|cli-fallback` (default `"auto"`)
     - `AGY_FAMILY_MIN_TIMESTAMP_MS` (optional, default `1796832000000`)
   - **Scheduling without `systemd`**:
     - `--daemon --interval 600` (runs in background via `nohup ... &` from a Colab setup cell; catches `SIGTERM`/`SIGINT` to perform a final flush).
     - `--once` (single immediate sync; suitable for manual end-of-session flush or `agy` post-hook).
   - **CLI-only fallback (`--source auto|sqlite|cli-fallback`)**:
     - If `trajectory_store.sqlite` does not exist (because Colab runs headless `agy` CLI without `usage-monitor` sidecar), `--source auto` (or `cli-fallback`) invokes `cli-usage.mjs overview --json` (if installed) to extract daily/model totals bucketed to the current/day anchor hour, setting `device.account_mode = "assumed_single_account"` and `sync_status = "cli_fallback"`. When `trajectory_store.sqlite` exists, `"sqlite"` is always preferred (`account_mode = "verified_account"`).

---

## 3. Authentication & Security Contract

### 3.1 Member Ingest Auth (Collector -> Worker)
- Header: `Authorization: Bearer <ingest_token>`
- Worker computes `SHA-256(ingest_token)` (lowercase 64-char hex) and queries `SELECT member_id, display_name, active FROM members WHERE ingest_token_hash = ?`.
- If missing or `active !== 1` -> `401 Unauthorized`.
- `member_id` is **always** derived from the token row; any `member_id` in the request body is ignored.

### 3.2 Family Viewer & Admin Auth (Browser -> Worker)
- Cloudflare Worker secrets:
  - `FAMILY_VIEWER_TOKEN` (`wrangler secret put FAMILY_VIEWER_TOKEN`) — read-only dashboard access (`role: "viewer"`).
  - `FAMILY_ADMIN_TOKEN` (`wrangler secret put FAMILY_ADMIN_TOKEN`) — administrative access (`role: "admin"`).
  - **`SESSION_SIGNING_SECRET` (recommended)** (`wrangler secret put SESSION_SIGNING_SECRET`) — dedicated HMAC secret for session cookies.
- **Role-split signing keys**:
  - `viewer` v2 cookies and legacy v1 cookies use `SESSION_SIGNING_SECRET || SHA-256("session:" + (FAMILY_VIEWER_TOKEN || FAMILY_ADMIN_TOKEN))`.
  - `admin` v2 cookies **always** use `SHA-256("session-admin:" + FAMILY_ADMIN_TOKEN + ":" + (SESSION_SIGNING_SECRET || ""))`, so a viewer possessing `FAMILY_VIEWER_TOKEN` can never forge an admin cookie, and rotating `FAMILY_ADMIN_TOKEN` immediately invalidates existing admin sessions.
- Cookie format (`agy_family_session`):
  - v2: `<base64url({"v":2,"role":"viewer"|"admin","iat":...,"exp":...})>.<base64url(HMAC_SHA256(role_key, payload_b64))>`
  - Legacy v1 (backward-compatible, always verified as `role: "viewer"`): `<exp_epoch_sec>.<base64url(HMAC_SHA256(viewer_key, exp_epoch_sec))>`.
- Cookie attributes: `HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000` + `; Secure` whenever request protocol is `https:`.
- `/api/v1/dashboard/*` accepts viewer or admin cookies / Bearer tokens; `/api/v1/cycles/*` and `/api/v1/admin/*` strictly require `role: "admin"` (constant-time comparison).
- Frontend convenience: opening `https://quota.example.com/?token=<viewer_token>` automatically POSTs `/api/v1/auth/login` with that token and removes `?token` from the browser URL via `history.replaceState`.

### 3.3 Standard Error Envelope
Every non-2xx JSON response MUST follow:
```json
{
  "ok": false,
  "error": {
    "code": "INVALID_PAYLOAD",
    "message": "Human-readable explanation"
  }
}
```
Standard error codes: `UNAUTHORIZED` (401), `FORBIDDEN` (403), `NOT_FOUND` (404), `INVALID_PAYLOAD` (400), `CONFLICT` (409), `INTERNAL_ERROR` (500).

---

## 4. Exact HTTP API Contract

### 4.1 `GET /api/v1/health` (Public)
Used by `agy-family-doctor.mjs`, platform updaters, and collector auto-update to check connectivity, TLS, proxy configuration, and release metadata.

**Response `200 OK`**:
```json
{
  "ok": true,
  "service": "agy-family-quota-monitor",
  "schema_version": 1,
  "version": "1.4.0",
  "latest_collector_version": "1.4.0",
  "release_download_url": "",
  "release_sha256": null,
  "timezone": "Asia/Shanghai",
  "pool_mode": "shared",
  "tracking_start_ms": 1796832000000,
  "server_time_ms": 1796918400000
}
```

---

### 4.2 `POST /api/v1/ingest` (Auth: Member Bearer Token)

**Request Body**:
```json
{
  "schema_version": 1,
  "sent_at_ms": 1796918400000,
  "device": {
    "device_id": "win-pc-8f3a1c2d",
    "device_label": "Office-Win",
    "os": "win32",
    "is_ephemeral": false,
    "account_mode": "verified_account",
    "collector_version": "1.0.0",
    "usage_monitor_version": "1.6.2",
    "sync_status": "ok",
    "sync_note": null
  },
  "sync_window": {
    "timezone": "Asia/Shanghai",
    "from_bucket_ms": 1796313600000,
    "to_bucket_ms": 1796918400000
  },
  "hourly": [
    {
      "bucket_hour": "2026-12-10 14:00",
      "bucket_start_ms": 1796882400000,
      "report_date": "2026-12-10",
      "totals": {
        "calls": 18,
        "sessions": 2,
        "input_tokens": 14500,
        "cache_read_tokens": 320000,
        "output_tokens": 9200,
        "thinking_tokens": 4100,
        "total_tokens": 343700,
        "cost_usd": 0.4821,
        "saved_cost_usd": 0.864,
        "unpriced_calls": 0
      },
      "models": [
        {
          "model_id": "claude-sonnet-4-6",
          "model_short": "sonnet",
          "pool_key": "claude_gpt",
          "calls": 12,
          "input_tokens": 10000,
          "cache_read_tokens": 250000,
          "output_tokens": 6200,
          "thinking_tokens": 3100,
          "total_tokens": 266200,
          "cost_usd": 0.398,
          "saved_cost_usd": 0.675,
          "unpriced_calls": 0
        },
        {
          "model_id": "gemini-4-argon-high",
          "model_short": "argon-4-high",
          "pool_key": "gemini",
          "calls": 6,
          "input_tokens": 4500,
          "cache_read_tokens": 70000,
          "output_tokens": 3000,
          "thinking_tokens": 1000,
          "total_tokens": 77500,
          "cost_usd": 0.0841,
          "saved_cost_usd": 0.189,
          "unpriced_calls": 0
        }
      ]
    }
  ],
  "quota_snapshot": {
    "observed_at_ms": 1796918310000,
    "is_stale": false,
    "tier": {
      "tier_id": "ultra_20x",
      "tier_name": "Ultra 20x",
      "tier_multiplier": 20,
      "plan_name": "Google AI Ultra"
    },
    "pools": [
      {
        "pool_key": "gemini",
        "pool_family": "Gemini",
        "remaining_5h_pct": 82.0,
        "reset_5h_ms": 1796929200000,
        "remaining_weekly_pct": 91.5,
        "reset_weekly_ms": 1797436800000,
        "recent_points": [
          [1796914800000, 86.0, 92.0],
          [1796918310000, 82.0, 91.5]
        ]
      },
      {
        "pool_key": "claude_gpt",
        "pool_family": "Claude & GPT",
        "remaining_5h_pct": 64.0,
        "reset_5h_ms": 1796925600000,
        "remaining_weekly_pct": 78.0,
        "reset_weekly_ms": 1797436800000,
        "recent_points": [
          [1796914800000, 71.0, 80.5],
          [1796918310000, 64.0, 78.0]
        ]
      }
    ]
  }
}
```
*(Notes: `quota_snapshot` MAY be `null` if `account_quota_history.json` does not exist yet or is unavailable in CLI-fallback mode. `hourly` MAY be `[]` for heartbeat/quota-only syncs. Max `hourly` entries per request: `744` (31 days × 24h).)*

**Server Validation & Upsert Semantics**:
1. Validate `schema_version === 1`, valid `device.device_id` (`^[a-zA-Z0-9._-]{3,64}$`), valid `os`, safe non-negative integers (`Number.isSafeInteger`) on all integer counters, finite non-negative numbers on costs, `bucket_start_ms % 3600000 === 0`, valid `report_date` (`YYYY-MM-DD`), valid `pool_key`.
   - **Clock-skew guard (`MAX_CLOCK_SKEW_MS = 15 * 60_000`)**:
     - Any `hourly[].bucket_start_ms > floorHourMs(serverNowMs + MAX_CLOCK_SKEW_MS)` is rejected with `400 INVALID_PAYLOAD` (future bucket / check device clock).
     - `model_id` is trimmed **before** duplicate detection within an hour bucket.
     - `quota_snapshot.observed_at_ms > serverNowMs + MAX_CLOCK_SKEW_MS`: the entire `quota_snapshot` is ignored (hourly usage still upserts cleanly) and the `200 OK` response includes the additive field `"quota_ignored_reason": "future_observed_at"`.
     - `quota_snapshot.observed_at_ms` in `(serverNowMs, serverNowMs + MAX_CLOCK_SKEW_MS]`: clamped to `serverNowMs`.
   - **Server-side staleness & normalization**:
     - `is_stale` is always recomputed on the server: `is_stale = incoming.is_stale || observed_at_ms <= 0 || (serverNowMs - observed_at_ms > 21600000)`.
     - `reset_5h_ms` / `reset_weekly_ms` equal to `0` normalize to `null`; `pool_family` is always derived server-side from `pool_key`; `tier.*` strings are capped at 64 chars.
     - Auto-calibration skips any pool where both `eq_full_5h_usd` and `eq_full_weekly_usd` are present and `eq_full_weekly_usd < eq_full_5h_usd`.
2. **Non-destructive hourly upsert** (CRITICAL for ephemeral Colab & partial windows):
   - ONLY touch `(bucket_start_ms, member_id, device_id)` rows explicitly present in `hourly[]`. Never delete hours omitted from `hourly[]`.
   - Prefetch existing `device_hourly_usage` and `device_hourly_models` rows for `(member_id, device_id)` across `[min(bucket_start_ms), max(bucket_start_ms)]` and diff against incoming data to conserve D1 `rows_written`:
     - Skip unchanged `device_hourly_usage` and `device_hourly_models` rows completely (0 writes).
     - For mutated hours/models, emit `INSERT ... ON CONFLICT DO UPDATE` (omitting unchanged indexed columns `report_date`/`pool_key` on in-place updates) and surgical `DELETE FROM device_hourly_models WHERE bucket_start_ms = ? AND member_id = ? AND device_id = ? AND model_id = ?` only for removed `model_id`s.
     - `hours_upserted` and `models_upserted` in the response reflect the actual mutated counts (`0` on identical replays).
3. **Device heartbeat**: Upsert `devices` with `last_seen_at = serverNowMs`.
4. **Monotonic Quota & Auto-Cycle Evaluation** (when `quota_snapshot != null`):
   - Self-heal: any existing `shared_quota_state`, `member_quota_snapshots`, or `pool_capacity_state` row whose `observed_at_ms` / `auto_observed_at_ms > serverNowMs + MAX_CLOCK_SKEW_MS` is treated as stale so the next fresh snapshot overwrites it.
   - For each pool in `quota_snapshot.pools`:
     - Both `member_quota_snapshots` and `shared_quota_state` use the same freshness-preserving monotonic rule: upsert ONLY if `(existing missing)` OR `(incoming.is_stale === false && existingIsStale)` OR `(incoming.is_stale === existingIsStale && incoming.observed_at_ms >= existing.observed_at_ms)`.
     - Evaluate automatic weekly cycle transition (Section 5) on `shared_quota_state` (for `scope_type = 'shared'`) AND on `member_quota_snapshots` (if `pool_mode === 'per_member'`).
5. **v2 Alert Extension Point**: Invoke no-op stub `await afterIngestHook(env, { memberId, deviceId, quotaSnapshot, cyclesOpened })`.

**Response `200 OK`** (`quota_ignored_reason` is omitted unless a future-skewed quota snapshot was ignored):
```json
{
  "ok": true,
  "member_id": "hajimi",
  "device_id": "win-pc-8f3a1c2d",
  "hours_upserted": 14,
  "models_upserted": 26,
  "pools_updated": ["gemini", "claude_gpt"],
  "cycles_opened": [
    {
      "cycle_id": 3,
      "pool_key": "claude_gpt",
      "open_reason": "bonus_early_reset",
      "cycle_start_ms": 1796916000000
    }
  ],
  "server_time_ms": 1796918401234
}
```

---

### 4.3 Dashboard Authentication Endpoints

#### `POST /api/v1/auth/login`
- **Request**: `{ "token": "<FAMILY_VIEWER_TOKEN>" }`
- **Response `200 OK`** (+ `Set-Cookie: agy_family_session=...`):
  ```json
  { "ok": true, "authenticated": true, "expires_at_ms": 1799510400000 }
  ```
- **Failure `401 Unauthorized`**: Standard error envelope (`code: "UNAUTHORIZED"`).

#### `POST /api/v1/auth/logout`
- **Response `200 OK`** (+ `Set-Cookie: agy_family_session=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax`):
  ```json
  { "ok": true, "authenticated": false }
  ```

#### `GET /api/v1/auth/me`
- **Response `200 OK`** (never 401; used by SPA on boot to decide whether to show unlock overlay):
  ```json
  {
    "ok": true,
    "authenticated": true,
    "timezone": "Asia/Shanghai",
    "pool_mode": "shared",
    "server_time_ms": 1796918400000
  }
  ```

---

### 4.4 `GET /api/v1/dashboard/summary` (Auth: Viewer Cookie or Viewer Bearer)

**Query Parameters**:
- `range`: `"cycle"` (default) \| `"5h"` \| `"today"` \| `"7d"` \| `"30d"`
- `pool`: `"all"` (default) \| `"gemini"` \| `"claude_gpt"`
- `pool_mode`: `"shared"` (default, from `app_settings`) \| `"per_member"`
- `cycle_id`: optional integer; when provided, overrides `range` to inspect that exact historical (or active) cycle from `quota_cycles` (and scopes usage to that cycle's `pool_key` and `[cycle_start_ms, cycle_end_ms)`).

**Window Resolution Rules**:
- `range=today`: `report_date = today(UTC+8)` (`bucket_start_ms >= todayStartMs`).
- `range=7d`: last 7 calendar days including today (`today - 6d` .. `today`, UTC+8).
- `range=30d`: last 30 calendar days including today (`today - 29d` .. `today`, UTC+8).
- `range=5h`:
  - When `pool` is `"gemini"` or `"claude_gpt"` and `shared_quota_state.reset_5h_ms > now`: `[floorHour(reset_5h_ms - 5h), now]`; else `[floorHour(now - 5h), now]`.
  - When `pool="all"`: each pool uses its own 5h start (`reset_5h_ms - 5h` or `now - 5h`); `other` uses `min`.
- `range=cycle`:
  - Uses active row(s) in `quota_cycles` (`cycle_end_ms IS NULL`) for `scope_type = 'shared'` (or `'member'` when `pool_mode = 'per_member'`).
  - When `pool="gemini"` or `pool="claude_gpt"`: filter `device_hourly_models` where `pool_key = pool` AND `bucket_start_ms >= floorHour(activeCycle.cycle_start_ms)` (and `< cycle_end_ms` if closed).
  - When `pool="all"`: sum each pool's rows in `device_hourly_models` within **that pool's own active cycle** (`gemini` rows since `gemini.cycle_start_ms`, `claude_gpt` rows since `claude_gpt.cycle_start_ms`, `other` rows since `min(gemini, claude_gpt)`).

**Exact Response `200 OK`**:
```json
{
  "ok": true,
  "meta": {
    "range": "cycle",
    "pool": "all",
    "pool_mode": "shared",
    "selected_cycle_id": null,
    "timezone": "Asia/Shanghai",
    "tracking_start_ms": 1796832000000,
    "server_time_ms": 1796918400000,
    "window": {
      "effective_from_ms": 1796832000000,
      "effective_to_ms": 1796918400000,
      "per_pool_windows": {
        "gemini":     { "cycle_id": 1, "from_ms": 1796832000000, "to_ms": null },
        "claude_gpt": { "cycle_id": 2, "from_ms": 1796832000000, "to_ms": null }
      }
    }
  },
  "shared_pools": [
    {
      "pool_key": "gemini",
      "pool_family": "Gemini",
      "remaining_5h_pct": 82.0,
      "reset_5h_ms": 1796929200000,
      "remaining_weekly_pct": 91.5,
      "reset_weekly_ms": 1797436800000,
      "tier_name": "Ultra 20x",
      "tier_multiplier": 20,
      "is_stale": false,
      "observed_at_ms": 1796918310000,
      "reported_by_member": "hajimi",
      "reported_by_display_name": "哈基米",
      "reported_by_device": "Office-Win",
      "cycle_usage": {
        "calls": 180,
        "total_tokens": 5200000,
        "uncached_tokens": 620000,
        "cache_read_tokens": 4100000,
        "output_tokens": 480000,
        "cost_usd": 8.42
      }
    },
    {
      "pool_key": "claude_gpt",
      "pool_family": "Claude & GPT",
      "remaining_5h_pct": 64.0,
      "reset_5h_ms": 1796925600000,
      "remaining_weekly_pct": 78.0,
      "reset_weekly_ms": 1797436800000,
      "tier_name": "Ultra 20x",
      "tier_multiplier": 20,
      "is_stale": false,
      "observed_at_ms": 1796918310000,
      "reported_by_member": "hajimi",
      "reported_by_display_name": "哈基米",
      "reported_by_device": "Office-Win",
      "cycle_usage": {
        "calls": 240,
        "total_tokens": 7100000,
        "uncached_tokens": 890000,
        "cache_read_tokens": 5500000,
        "output_tokens": 710000,
        "cost_usd": 24.15
      }
    }
  ],
  "active_cycles": {
    "gemini": {
      "cycle_id": 1,
      "scope_type": "shared",
      "member_id": "__shared__",
      "pool_key": "gemini",
      "cycle_number": 1,
      "cycle_start_ms": 1796832000000,
      "expected_reset_ms": 1797436800000,
      "cycle_end_ms": null,
      "open_reason": "activation",
      "prev_remaining_pct": null,
      "new_remaining_pct": null,
      "note": "20x 家庭组激活起算"
    },
    "claude_gpt": {
      "cycle_id": 2,
      "scope_type": "shared",
      "member_id": "__shared__",
      "pool_key": "claude_gpt",
      "cycle_number": 1,
      "cycle_start_ms": 1796832000000,
      "expected_reset_ms": 1797436800000,
      "cycle_end_ms": null,
      "open_reason": "activation",
      "prev_remaining_pct": null,
      "new_remaining_pct": null,
      "note": "20x 家庭组激活起算"
    }
  },
  "cycles": [
    {
      "cycle_id": 2,
      "pool_key": "claude_gpt",
      "cycle_number": 1,
      "cycle_start_ms": 1796832000000,
      "cycle_end_ms": null,
      "open_reason": "activation",
      "note": "20x 家庭组激活起算",
      "is_active": true
    }
  ],
  "kpis": {
    "total_tokens": 12300000,
    "input_tokens": 1510000,
    "cache_read_tokens": 9600000,
    "output_tokens": 1190000,
    "thinking_tokens": 520000,
    "cache_hit_pct": 86.4,
    "cost_usd": 32.57,
    "saved_cost_usd": 41.20,
    "calls": 420,
    "unpriced_calls": 0,
    "active_members": 3,
    "total_members": 3,
    "lowest_pool": {
      "pool_key": "claude_gpt",
      "pool_family": "Claude & GPT",
      "window_type": "5h",
      "remaining_pct": 64.0,
      "reset_ms": 1796925600000
    }
  },
  "members": [
    {
      "member_id": "hajimi",
      "display_name": "哈基米",
      "avatar_color": "#3b82f6",
      "calls": 210,
      "input_tokens": 760000,
      "cache_read_tokens": 4900000,
      "output_tokens": 610000,
      "thinking_tokens": 280000,
      "total_tokens": 6270000,
      "cost_usd": 17.40,
      "saved_cost_usd": 21.50,
      "cache_hit_pct": 86.6,
      "cost_share_pct": 53.4,
      "token_share_pct": 51.0,
      "uncached_share_pct": 50.7,
      "by_pool": {
        "gemini":     { "calls": 90,  "total_tokens": 2700000, "cost_usd": 4.20 },
        "claude_gpt": { "calls": 120, "total_tokens": 3570000, "cost_usd": 13.20 },
        "other":      { "calls": 0,   "total_tokens": 0,       "cost_usd": 0 }
      },
      "quota_snapshots": [
        {
          "pool_key": "gemini",
          "pool_family": "Gemini",
          "remaining_5h_pct": 82.0,
          "reset_5h_ms": 1796929200000,
          "remaining_weekly_pct": 91.5,
          "reset_weekly_ms": 1797436800000,
          "is_stale": false,
          "observed_at_ms": 1796918310000
        }
      ],
      "last_seen_at": 1796918400000,
      "device_count": 2
    }
  ],
  "trend": {
    "granularity": "day",
    "buckets": [
      {
        "key": "2026-12-10",
        "label": "12-10",
        "total_tokens": 12300000,
        "cost_usd": 32.57,
        "calls": 420,
        "by_member": {
          "hajimi": { "total_tokens": 6270000, "cost_usd": 17.40, "calls": 210 }
        }
      }
    ]
  },
  "models": [
    {
      "model_id": "claude-sonnet-4-6",
      "model_short": "sonnet",
      "pool_key": "claude_gpt",
      "calls": 180,
      "input_tokens": 610000,
      "cache_read_tokens": 4200000,
      "output_tokens": 490000,
      "thinking_tokens": 210000,
      "total_tokens": 5300000,
      "cost_usd": 18.90,
      "cost_share_pct": 58.0,
      "top_member_id": "hajimi",
      "top_member_name": "哈基米"
    }
  ],
  "devices": [
    {
      "member_id": "hajimi",
      "display_name": "哈基米",
      "device_id": "win-pc-8f3a1c2d",
      "device_label": "Office-Win",
      "os": "win32",
      "is_ephemeral": false,
      "ephemeral_session_count": 1,
      "account_mode": "verified_account",
      "collector_version": "1.0.0",
      "usage_monitor_version": "1.6.2",
      "last_seen_at": 1796918400000,
      "last_sync_status": "ok",
      "last_sync_note": null
    }
  ]
}
```
*(Notes: `trend.granularity` is `"hour"` for `range=5h` and `range=today`, and `"day"` for `range=cycle|7d|30d` (or `"hour"` when a cycle spans `< 36h`). `devices[]` collapses multiple `is_ephemeral = 1` containers per `(member_id, device_label)` into one summary row with the freshest `last_seen_at` and `ephemeral_session_count` so Colab sessions do not clutter the Device Health table! `cache_hit_pct = (input_tokens + cache_read_tokens) > 0 ? round(cache_read_tokens / (input_tokens + cache_read_tokens) * 100, 1) : 0`.)*

---

### 4.5 Manual Cycle Reset & Undo Endpoints (Auth: Admin Cookie or Admin Bearer)

#### `POST /api/v1/cycles/reset`
Manually opens a new weekly cycle (e.g. when Google grants a bonus early reset) and closes the currently active cycle(s).

**Request Body**:
```json
{
  "scope": "all_pools",
  "pool_key": null,
  "pool_mode": "shared",
  "member_id": null,
  "reset_at_ms": 1796918400000,
  "note": "谷歌发福利提前重置周额度"
}
```
- `scope`: `"all_pools"` (resets both `gemini` and `claude_gpt`) \| `"pool"` (requires `pool_key: "gemini" | "claude_gpt"`).
- `pool_mode`: `"shared"` (default; `member_id` ignored -> uses `'__shared__'`) \| `"per_member"` (requires valid `member_id`).
- `reset_at_ms`: optional epoch ms (defaults to `Date.now()`); MUST be `> current_active_cycle.cycle_start_ms` and `<= Date.now() + 300000`.

**Response `200 OK`**:
```json
{
  "ok": true,
  "cycles_opened": [
    {
      "cycle_id": 3,
      "scope_type": "shared",
      "member_id": "__shared__",
      "pool_key": "gemini",
      "cycle_number": 2,
      "cycle_start_ms": 1796918400000,
      "open_reason": "manual_reset",
      "note": "谷歌发福利提前重置周额度"
    }
  ]
}
```

#### `POST /api/v1/cycles/undo`
Reverts the most recent cycle reset for a pool (e.g., if auto-detection or an accidental manual click opened an unintended cycle) by deleting the latest active cycle (`cycle_number > 1`) and reopening the immediately preceding cycle (`SET cycle_end_ms = NULL`).

**Request Body**:
```json
{
  "pool_key": "claude_gpt",
  "pool_mode": "shared",
  "member_id": null
}
```
*(Cannot undo `cycle_number === 1` (`open_reason = 'activation'`); returns `409 CONFLICT`.)*

**Response `200 OK`**:
```json
{
  "ok": true,
  "reverted_cycle_id": 4,
  "restored_cycle_id": 2,
  "pool_key": "claude_gpt"
}
```

---

## 5. Automatic Weekly Quota Reset & Bonus-Reset Detection Rules

Evaluated in `POST /api/v1/ingest` **only** when:
- `incoming.is_stale === false`
- `incoming.remaining_weekly_pct != null`
- `prev` exists AND `incoming.observed_at_ms > prev.observed_at_ms`
- Cooldown satisfied: `incoming.observed_at_ms - activeCycle.cycle_start_ms >= 1800000` (30 min)

Let `prevUsed = 100 - prev.remaining_weekly_pct`, `newUsed = 100 - incoming.remaining_weekly_pct`:

1. **Update `expected_reset_ms`**: If `incoming.reset_weekly_ms != null` and no reset occurred, keep `activeCycle.expected_reset_ms` synced when `|incoming.reset_weekly_ms - prev.reset_weekly_ms| <= 3600000` (minor clock drift).
2. **Scheduled Reset (`open_reason = 'scheduled_reset'`)**:
   - Triggered if `prev.reset_weekly_ms != null` AND:
     - `incoming.observed_at_ms >= prev.reset_weekly_ms`, **OR**
     - `incoming.reset_weekly_ms != null && incoming.reset_weekly_ms > prev.reset_weekly_ms + 3600000`
   - `newCycleStartMs = prev.reset_weekly_ms != null && prev.reset_weekly_ms <= incoming.observed_at_ms ? prev.reset_weekly_ms : incoming.observed_at_ms`
3. **Bonus Early Reset (`open_reason = 'bonus_early_reset'`)**:
   - Triggered if NOT a scheduled reset AND a candidate jump satisfies `isBonusResetJump(prePct, jumpPct)`:
     - **`rolloverDrop`**: `prevUsed >= 5 && newUsed < 1` (jumped back to `>99%`), **OR**
     - **`weeklySuddenResetDrop`**: `prevUsed >= 15 && newUsed <= prevUsed * 0.25 && (prevUsed - newUsed) >= 15`
   - **Sustained-Elevation Confirmation & Transient Spike Guard (`BONUS_RESET_CONFIRM_MS = 180000`)**:
     - Merge any active `pending_bonus_reset:<scope>:<member>:<pool>` tail anchor, `prev`, `incoming.recent_points` (deduplicated & clamped `<= incoming.observed_at_ms`), and authoritative `incoming.remaining_weekly_pct` into a chronological `[tsMs, remWeeklyPct]` series (`buildObservationSeries`).
     - Scan jumps with `jumpTs >= max(activeCycle.cycle_start_ms + 1800000, cycle_undo_floor + 1)`:
       - **Snap-back rejection**: if any subsequent observation reaches `<= prePct + min(2, (jumpPct - prePct) * 0.25)` before staying elevated for `180000` ms (`3 min`), treat the jump as a transient API glitch and continue scanning (so a later real reset still pins to its true `jumpTs`).
       - **Confirmed cut**: once elevated above `snapbackCeiling` for `>= 180000` ms (even if heavy usage subsequently drops quota, e.g. `100% -> 80%`), open `bonus_early_reset` at `newCycleStartMs = jumpTs` and clear any pending key.
       - **Deferred tail spike**: if `< 180000` ms has elapsed after an un-reverted jump at the tail of the series, persist `pending_bonus_reset:<scope>:<member>:<pool>` in `app_settings` (24h TTL) without cutting yet; the next sync confirms at `jumpTs` or clears on snap-back (`scheduled_reset`, `manual_reset`, and `undo` also clear pending).
     - **Undo replay guard & legacy compatibility**: undoing a `bonus_early_reset` via `POST /api/v1/cycles/undo` records `cycle_undo_floor:<scope>:<member>:<pool>` = `max(cycle_start_ms, nowMs)` in `app_settings` so replaying `recent_points` cannot immediately reopen the reverted cycle; legacy callers that omit `recent_points` (with no pending entry) retain direct `isBonusResetJump(prev, incoming)` evaluation.
4. **Atomic Transition**:
   - Inside one D1 batch:
     1. `UPDATE quota_cycles SET cycle_end_ms = ?, weights_snapshot_json = ? WHERE cycle_id = ?`
     2. `INSERT INTO quota_cycles (scope_type, member_id, pool_key, cycle_number, cycle_start_ms, expected_reset_ms, cycle_end_ms, open_reason, prev_remaining_pct, new_remaining_pct, triggered_by_member, note, created_at) VALUES (...)`
     3. Delete any `pending_bonus_reset:*` row for that `(scope_type, member_id, pool_key)`.

---

## 6. v1.1 Contract Extension (Dual-Role Auth, Quota Allocation, Auto-Calibration & Admin API)

> **Service Version**: `1.1.0` (`schema_version` remains `1` for full collector backward compatibility).  
> **Live D1 Migration**: [`backends/cloudflare-worker/migrations/002_quota_shares_and_admin.sql`](../backends/cloudflare-worker/migrations/002_quota_shares_and_admin.sql).

### 6.1 Schema Additions (v1.1)
1. **`members.quota_shares`** (`REAL NOT NULL DEFAULT 5`): relative quota weight per member (valid range `[0.5, 1000]`). Example: three members with `5`, `5`, `10` shares receive `25%`, `25%`, `50%` of each shared pool.
2. **`pool_capacity_state`** (seeded with `gemini`: `600` / `2400` USD and `claude_gpt`: `24.6` / `49.1` USD):
   - Precedence for effective full-pool USD capacity per window (`5h` / `weekly`):
     1. `override_eq_full_*_usd` (`capacity_source = "manual_override"`)
     2. `auto_eq_full_*_usd` (`capacity_source = "calibrated"`)
     3. `default_eq_full_*_usd` (`capacity_source = "default_baseline"`)

### 6.2 Two-Tier Role Authentication (`viewer` vs `admin`)
- Worker secrets:
  - `FAMILY_VIEWER_TOKEN` -> `role: "viewer"` (read-only dashboard access)
  - `FAMILY_ADMIN_TOKEN` -> `role: "admin"` (dashboard + cycle reset/undo + `/api/v1/admin/*` management)
  - Constant-time matching checks `FAMILY_ADMIN_TOKEN` first, then `FAMILY_VIEWER_TOKEN`.
  - If `FAMILY_ADMIN_TOKEN` is unset, `admin_configured: false` and `FAMILY_VIEWER_TOKEN` still authenticates as `"viewer"`.
- **v2 Signed Session Cookie (`agy_family_session`)**:
  - Format: `<base64url(JSON.stringify({ v: 2, role, iat, exp }))>.<base64url(HMAC_SHA256(signing_key, payloadB64))>`
  - Legacy v1 cookies (`<exp_epoch_sec>.<sig>`) remain accepted and map to `role: "viewer"`.
- **Updated Auth Responses**:
  - `POST /api/v1/auth/login` (`200 OK`):
    ```json
    {
      "ok": true,
      "authenticated": true,
      "role": "admin",
      "expires_at_ms": 1799510400000
    }
    ```
  - `GET /api/v1/auth/me` (`200 OK`, never 401):
    ```json
    {
      "ok": true,
      "authenticated": true,
      "role": "admin",
      "auth_mode": "cookie",
      "admin_configured": true,
      "timezone": "Asia/Shanghai",
      "pool_mode": "shared",
      "server_time_ms": 1796918400000
    }
    ```
    *(When unauthenticated: `authenticated: false`, `role: null`, `auth_mode: null`.)*
- **Role Enforcement (`requireAdmin`)**:
  - Unauthenticated -> `401 UNAUTHORIZED`
  - Authenticated as `role: "viewer"` -> `403 FORBIDDEN` with `error.message: "需要家庭管理员权限"`
  - Protected endpoints: `POST /api/v1/cycles/reset`, `POST /api/v1/cycles/undo`, and ALL `/api/v1/admin/*` routes.

### 6.3 Ingest Auto-Calibration (`quota_snapshot.pools[].rate_estimate`)
- Optional object on each entry in `POST /api/v1/ingest` -> `quota_snapshot.pools[]`:
  ```json
  {
    "eq_full_5h_usd": 600,
    "eq_full_weekly_usd": 2400,
    "rate_5h_pct_per_usd": 0.1667,
    "rate_weekly_pct_per_usd": 0.0417,
    "samples_5h": 46,
    "samples_weekly": 36,
    "source_5h": "calibrated",
    "source_weekly": "calibrated",
    "model_multipliers": [
      {
        "series_key": "gemini-4-carbon",
        "model_label": "Gemini 4 Carbon",
        "multiplier": 3,
        "samples": 40
      },
      {
        "series_key": "gemini-4-neon",
        "model_label": "Gemini 4 Neon",
        "multiplier": 1,
        "samples": 36
      }
    ]
  }
  ```
- Validation:
  - `eq_full_5h_usd` and `eq_full_weekly_usd` must be finite numbers in `[1, 1000000]` (optional when `model_multipliers` is non-empty). Missing or invalid fields are silently ignored without rejecting ingest.
  - `model_multipliers` (optional, max 32 entries): each entry requires `series_key` (`/^[a-z0-9][a-z0-9-]{1,63}$/`), `model_label` (`/^[A-Za-z0-9 ._()&-]{1,64}$/`), `multiplier` finite in `[0.1, 20]` (rounded to 2 decimals), and `samples` integer in `[5, 10000000]`.
  - **Collector extraction rule (`cli-status-snapshot.json`)**:
    - When `rateEstimate.models` is an array, the collector NEVER falls back to top-level `eqFull5hUsd / eqFullWeeklyUsd` (which fluctuates with the last-used model, e.g. jumping from `$600/$2400` to `$200/$800` on a `3×` model). Instead, pool-level `eq_full_5h_usd` / `eq_full_weekly_usd` are taken exclusively from `1×` baseline rows (`|multiplier - 1| <= 0.05` and `samples >= 5`, choosing the highest-`samples` row per window). Single-model machines with no `1×` row emit `eq_full_5h_usd: null, eq_full_weekly_usd: null`. Legacy snapshots where `rateEstimate.models === undefined` preserve top-level extraction.
    - `model_multipliers` is populated only when `rateEstimate.models` contains at least **2** valid finite `multiplier` entries (proving cross-model reference exists on that machine), filtered to `samples >= 5`, deduplicated by `series_key` (highest `samples` wins), and sorted ascending by `series_key`.
- Persistence: when `quota_snapshot.is_stale === false` and `observed_at_ms >= existing.auto_observed_at_ms`:
  - Updates `auto_eq_full_5h_usd` if `eq_full_5h_usd` is valid AND (`source_5h === "calibrated"` OR `samples_5h >= 5`).
  - Updates `auto_eq_full_weekly_usd` if `eq_full_weekly_usd` is valid AND (`source_weekly === "calibrated"` OR `samples_weekly >= 5`).
  - Never overwrites manual `override_eq_full_*_usd` values.
  - Upserts `model_multipliers` per `(pool_key, series_key, member_id, device_id)` into `device_model_multipliers` and recomputes cross-device median into `model_quota_weights` without overwriting `override_multiplier` (see Section 8).

### 6.4 Dashboard Summary v1.1 Additions (`GET /api/v1/dashboard/summary`)
- **`meta`** adds:
  - `role`: `"admin" | "viewer"`
  - `admin_configured`: `boolean`
- **`members[]`** adds to each member item:
  - `quota_shares`: `number`
  - `share_pct`: `number` (normalized across active members: `quota_shares / sum(active.quota_shares) * 100`, rounded to 2 decimals; `0` for inactive)
- **Top-level `quota_allocation`** (keeps `trend` intact for backward compatibility):
  ```json
  {
    "window": "weekly",
    "range": "cycle",
    "total_shares": 20,
    "pools": [
      {
        "pool_key": "gemini",
        "pool_family": "Gemini",
        "eq_full_usd": 2400,
        "eq_full_5h_usd": 600,
        "eq_full_weekly_usd": 2400,
        "capacity_source": "calibrated",
        "auto_samples": 36,
        "auto_observed_at_ms": 1796918310000,
        "official_used_pct": 8.5,
        "official_remaining_pct": 91.5,
        "attributed_used_pct": 0.35,
        "unattributed_used_pct": 8.15,
        "total_cost_usd": 8.42,
        "members": [
          {
            "member_id": "hajimi",
            "display_name": "哈基米",
            "avatar_color": "#3b82f6",
            "active": true,
            "quota_shares": 10,
            "allowance_pool_pct": 50,
            "allowance_usd": 1200,
            "used_cost_usd": 4.2,
            "used_pool_pct": 0.18,
            "used_of_allowance_pct": 0.35,
            "remaining_pool_pct": 49.83,
            "remaining_usd": 1195.8,
            "over_quota_pool_pct": 0,
            "status": "ok",
            "has_synced": true
          }
        ]
      }
    ]
  }
  ```
  - `window`: `"5h"` when `range === "5h"`, otherwise `"weekly"`.
  - `pools`: both `["gemini", "claude_gpt"]` when `pool === "all"`, or `[pool]` when filtered to a single pool.
  - `members`: all active members plus any inactive member with usage `> 0` in that pool/range, sorted by `used_pool_pct DESC, quota_shares DESC`.
  - `status`: `"over"` if `used_of_allowance_pct > 100`, `"warning"` if `>= 80`, else `"ok"`.
  - `unattributed_used_pct`: `official_used_pct != null ? Math.max(0, +(official_used_pct - attributed_used_pct).toFixed(2)) : null`.

### 6.5 Admin Management API (`/api/v1/admin/*`, ALL strictly `requireAdmin`)

#### 1. `GET /api/v1/admin/overview`
Returns members (NEVER includes `ingest_token_hash`), pool capacities, and group settings:
```json
{
  "ok": true,
  "total_shares": 20,
  "members": [
    {
      "member_id": "hajimi",
      "display_name": "哈基米",
      "avatar_color": "#3b82f6",
      "quota_shares": 10,
      "share_pct": 50,
      "active": true,
      "device_count": 2,
      "last_seen_at": 1796918400000,
      "created_at": 1796832000000,
      "updated_at": 1796832000000
    }
  ],
  "pool_capacities": [
    {
      "pool_key": "gemini",
      "pool_family": "Gemini",
      "default_eq_full_5h_usd": 600,
      "default_eq_full_weekly_usd": 2400,
      "auto_eq_full_5h_usd": 600,
      "auto_eq_full_weekly_usd": 2400,
      "auto_source_5h": "calibrated",
      "auto_source_weekly": "calibrated",
      "auto_samples_5h": 46,
      "auto_samples_weekly": 36,
      "auto_observed_at_ms": 1796918310000,
      "auto_reported_by": "hajimi",
      "override_eq_full_5h_usd": null,
      "override_eq_full_weekly_usd": null,
      "effective_eq_full_5h_usd": 600,
      "effective_eq_full_weekly_usd": 2400,
      "source_5h": "calibrated",
      "source_weekly": "calibrated",
      "updated_at": 1796918310000
    }
  ],
  "settings": {
    "tracking_start_ms": 1796832000000,
    "pool_mode": "shared",
    "timezone": "Asia/Shanghai",
    "latest_collector_version": "1.4.0",
    "release_download_url": "",
    "release_sha256": null
  }
}
```

#### 2. `PUT /api/v1/admin/members/shares`
Atomically updates shares (and optional `display_name` / `avatar_color`) across members.
- **Request**:
  ```json
  {
    "items": [
      { "member_id": "hajimi", "quota_shares": 10, "display_name": "哈基米", "avatar_color": "#3b82f6" },
      { "member_id": "bob", "quota_shares": 5 }
    ]
  }
  ```
  *(Validates `quota_shares` finite in `[0.5, 1000]`; `404 NOT_FOUND` if any `member_id` does not exist.)*
- **Response `200 OK`**: `{ "ok": true, "total_shares": 15, "members": [...] }`

#### 3. `POST /api/v1/admin/members`
Creates a member with a fresh WebCrypto `agy_mem_...` token (SHA-256 hashed in D1; plaintext returned ONCE).
- **Request**:
  ```json
  {
    "member_id": "carol",
    "display_name": "Carol",
    "avatar_color": "#10b981",
    "quota_shares": 5,
    "email": "carol@gmail.com"
  }
  ```
  *(`email` is optional and used ONLY to pre-populate `config_json.allowedAccounts` in the response; it is NEVER persisted to D1.)*
- **Response `201 Created`** (`409 CONFLICT` on duplicate `member_id`):
  ```json
  {
    "ok": true,
    "member": { "member_id": "carol", "display_name": "Carol", "avatar_color": "#10b981", "quota_shares": 5, "share_pct": 25, "active": true, "device_count": 0, "last_seen_at": null, "created_at": 1796918400000, "updated_at": 1796918400000 },
    "token": "agy_mem_...",
    "config_json": { "endpoint": "https://quota.example.com", "token": "agy_mem_...", "timezone": "Asia/Shanghai", "trackingStartAt": "2026-12-10T00:00:00+08:00", "allowedAccounts": ["carol@gmail.com"], "deviceLabel": "Carol-PC", "syncDays": 7, "proxy": null }
  }
  ```

#### 4. `PATCH /api/v1/admin/members/:id`
Updates any subset of `{ display_name, avatar_color, quota_shares, active }` (`active` accepts `0|1|false|true`).
- **Response `200 OK`**: `{ "ok": true, "member": {...}, "total_shares": 20, "members": [...] }`

#### 5. `POST /api/v1/admin/members/:id/rotate-token`
Rotates a member's ingest token (optional body `{ "email": "..." }`; empty body allowed).
- **Response `200 OK`**: `{ "ok": true, "member_id": "carol", "token": "agy_mem_...", "config_json": {...} }`

#### 6. `PUT /api/v1/admin/pool-capacities`
Sets or clears (`null`) manual full-pool USD capacity overrides for a pool.
- **Request**:
  ```json
  {
    "pool_key": "claude_gpt",
    "override_eq_full_5h_usd": 30,
    "override_eq_full_weekly_usd": null
  }
  ```
  *(Numbers must be finite in `[1, 1000000]`; `null` restores auto-calibrated or default baseline.)*
- **Response `200 OK`**: `{ "ok": true, "pool_capacity": {...}, "pool_capacities": [...] }`

#### 7. `PUT /api/v1/admin/settings`
Updates group runtime settings (`tracking_start_ms` positive integer ms, `pool_mode: "shared" | "per_member"`, `latest_collector_version` SemVer string, `release_download_url` empty string or `https://` URL <= 512 chars, and/or `release_sha256` `null`, empty string, or 64-hex SHA-256 with optional `sha256:` prefix). Invalid `release_sha256` format returns `400 INVALID_PAYLOAD`. Updating `tracking_start_ms` also syncs Cycle #1 (`open_reason = 'activation', cycle_number = 1`) `cycle_start_ms`.
- **Request**: `{ "tracking_start_ms": 1796832000000, "pool_mode": "shared", "latest_collector_version": "1.4.0", "release_download_url": "https://github.com/owner/repo/releases/latest", "release_sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" }`
- **Response `200 OK`**: `{ "ok": true, "settings": { "tracking_start_ms": 1796832000000, "pool_mode": "shared", "timezone": "Asia/Shanghai", "latest_collector_version": "1.4.0", "release_download_url": "https://github.com/owner/repo/releases/latest", "release_sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" } }`

---

## 7. v1.3.0–v1.4.0 Collector Version Notification, Release SHA-256 & Opt-In Auto-Update Contract

- `app_settings` stores three optional release keys (additive, zero D1 schema migration required):
  - `latest_collector_version` (default `"1.4.0"`, canonical SemVer without leading `v`; server floor auto-advances to deployed `SERVICE_VERSION`)
  - `release_download_url` (default `""`, empty string or validated `https://` URL pointing to GitHub Releases or a direct `.zip` archive)
  - `release_sha256` (default `null`, nullable lowercase 64-hex SHA-256 checksum of the release ZIP; accepts optional `sha256:` prefix on input and clears to `null` on `null` or `""`)
- All three keys are exposed on:
  - `GET /api/v1/health` (public, consumed by `scripts/update-windows.ps1`, `scripts/update-unix.sh`, and `collector/lib/auto-update.mjs`)
  - `GET /api/v1/dashboard/summary` under `meta` (consumed by Dashboard `renderDevicesPanel` to display `⬆️ 有新版 vX.Y.Z` on devices whose `collector_version < latest_collector_version`)
  - `GET /api/v1/admin/overview` & `PUT /api/v1/admin/settings` under `settings` (admin-only editable via `requireAdmin`)
- **Pre-Extraction Integrity Verification & Repo Pinning**:
  - `scripts/update-windows.ps1` (`-ExpectedSha256`, `-AllowedRepo`) and `scripts/update-unix.sh` (`--expected-sha256`, `--allowed-repo`) compute the downloaded ZIP's SHA-256 before extraction. When an expected hash is provided explicitly or inherited from `health.release_sha256` (for server-supplied release URLs), any mismatch aborts immediately before extraction. When an allowed repository (`owner/repo`) is configured, the candidate URL must match `^https://github.com/<owner>/<repo>(?:/|$)` (case-insensitive).
- **Opt-In Background Auto-Update (`collector/lib/auto-update.mjs`)**:
  - Controlled by `autoUpdate` (default `false`; env `AGY_FAMILY_AUTO_UPDATE`, CLI override `--no-auto-update`) and optional `autoUpdateRepo` (`owner/repo`; env `AGY_FAMILY_AUTO_UPDATE_REPO`).
  - Triggered only after a successful `--once` sync and before lock release. Enforces 7 safety gates: opt-in enabled & non-dry-run/non-daemon/non-ephemeral, HTTPS endpoint (rejects `insecureEndpoint`), skips `.git` clones, `latest_collector_version > COLLECTOR_VERSION`, valid `https://` `release_download_url` AND valid 64-hex `release_sha256` (refuses background auto-update if `release_sha256` is missing), `autoUpdateRepo` match if configured, and 6-hour per-version failure cooldown recorded in `state.json`.

---

## 8. v1.4 Model Quota Multipliers, Cycle Weight Snapshots & Admin Model Weights API

> **Migration**: [`backends/cloudflare-worker/migrations/003_model_quota_weights.sql`](../backends/cloudflare-worker/migrations/003_model_quota_weights.sql) (`schema_version` remains `1`; fully backward-compatible with v1.3.x collectors that omit `model_multipliers`).  
> **Accounting Invariant**: Collector `hourly[].models[].cost_usd` and D1 `device_hourly_models.cost_usd` **ALWAYS** store unmultiplied `1×` raw API list cost. Quota-equivalent weighting (`quota_cost_usd = cost_usd * effective_multiplier`) is applied dynamically at dashboard query time.

### 8.1 Canonical Model Series Key (`resolveModelSeriesKey`)
Shared identically by Collector (`collector/lib/pricing.mjs`) and Worker (`backends/cloudflare-worker/src/utils.js`) to align human labels (e.g. `"Gemini 4 Carbon (High)"`, `"Claude Opus 5.5"`, `"Orchestrator (Carbon)"`) and canonical `model_id` strings (e.g. `"gemini-4-carbon-high"`, `"claude-opus-5-5-high"`, `"gemini-4-hydrogen-tiered-high"`, `"gemini-pro-orchestrator"`):
1. Trim whitespace and iteratively strip trailing thinking/mode parenthetical suffixes matching `/\s*\((?:extra[\s-]*low|xhigh|high|medium|low|minimal|max|thinking|preview|fast)\)\s*$/i` (preserving model variant tags such as `(Carbon)` in `"Orchestrator (Carbon)"`).
2. Lowercase, replace runs of non-`[a-z0-9]` characters (spaces, `.`, `_`, `(`, `)`) with a single `-`, and trim leading/trailing `-`.
3. Normalize historical & catalog aliases (both before and after step 4 suffix stripping):
   - `gemini-pro-orchestrator` -> `orchestrator-carbon`
   - `gemini-pro-orchestrator-neon` -> `orchestrator-neon`
   - `gemini-pro-orchestrator-argon` -> `orchestrator-argon`
   - `gemini-helium` -> `gemini-4-helium`
   - `orchestrator-claude-opus-5-5` -> `orchestrator-opus-5-5`
   - `claude-opus-5-5-orchestrator` -> `orchestrator-opus-5-5`
4. Iteratively strip trailing tier/effort suffixes matching `/-(?:extra-low|tiered|xhigh|high|medium|low|minimal|max|thinking|preview|worker-agy)$/` only while the remaining string length is `>= 3`.

### 8.2 Schema & Cross-Device Median Aggregation
1. `device_model_multipliers (pool_key, series_key, member_id, device_id, model_label, multiplier, samples, observed_at_ms, updated_at)` — stores per-device observations (monotonic by `observed_at_ms`).
2. `model_quota_weights (pool_key, series_key, model_label, auto_multiplier, auto_samples, auto_device_count, auto_observed_at_ms, override_multiplier, updated_at)` — stores the cross-device mathematical median across observations from the last 7 days (falling back to all stored devices for a series if none reported in the last 7 days), plus optional admin `override_multiplier` (`[0.1, 20]`). Effective multiplier precedence: `override_multiplier ?? auto_multiplier ?? 1.0` (`source: "manual_override" | "calibrated" | "default"`).
3. `quota_cycles.weights_snapshot_json` (`TEXT`, nullable) — frozen archival weight snapshot:
   - Whenever a cycle closes (automatic `scheduled_reset`, `bonus_early_reset`, or manual `POST /api/v1/cycles/reset`), the Worker writes a JSON map `{ "<series_key>": <effective_multiplier>, ... }` for that pool into `weights_snapshot_json` on the closed cycle row.
   - `POST /api/v1/cycles/undo` clears both `cycle_end_ms = NULL` and `weights_snapshot_json = NULL` when reopening the prior cycle.
   - When querying a closed historical cycle (`cycle_id`), the dashboard strictly applies `weights_snapshot_json` (defaulting unlisted series to `1.0`) so future multiplier changes never rewrite historical cycle accounting. Legacy closed cycles with `weights_snapshot_json IS NULL` fall back to current `model_quota_weights`.

### 8.3 Dashboard Summary Additions (`GET /api/v1/dashboard/summary`)
- `kpis` / `totals`: preserves `1×` `cost_usd` and adds `quota_cost_usd`.
- `models[]`: preserves `1×` `cost_usd` and adds `series_key`, `quota_multiplier`, `quota_cost_usd`.
- `quota_allocation.pools[]`:
  - All allocation metrics (`attributed_used_pct`, `unattributed_used_pct`, member `used_pool_pct`, `used_of_allowance_pct`, `remaining_pool_pct`, `remaining_usd`, `over_quota_pool_pct`, `status`) use quota-equivalent `quota_cost_usd`.
  - Each member entry includes `used_cost_usd` (quota-equivalent USD, aligned with `allowance_usd` / `remaining_usd`), `used_quota_usd` (explicit quota-equivalent USD), and `raw_api_cost_usd` (`1×` raw API list cost).
  - Each pool includes `model_weights: [{ pool_key, series_key, model_label, effective_multiplier, auto_multiplier, override_multiplier, source, auto_samples, auto_device_count, auto_observed_at_ms }]`.
  - For partial calendar ranges (`range=today|7d|30d`), official pool percentages do not match the window scope, so `official_remaining_pct: null`, `official_used_pct: null`, `unattributed_used_pct: null`, and `is_partial_range: true` are returned.

### 8.4 Admin Model Weights Endpoints (Auth: `requireAdmin`)
- `GET /api/v1/admin/overview` adds top-level `model_weights: [...]` (merging `model_quota_weights` with model series seen in `device_hourly_models` over the last 30 days, sorted by `pool_key, series_key`).
- **`PUT /api/v1/admin/model-weights`**:
  - Sets or clears (`null`) manual multiplier overrides per `(pool_key, series_key)`.
  - **Request**:
    ```json
    {
      "items": [
        {
          "pool_key": "gemini",
          "series_key": "gemini-4-carbon",
          "model_label": "Gemini 4 Carbon",
          "override_multiplier": 3
        },
        {
          "pool_key": "gemini",
          "series_key": "gemini-4-neon",
          "override_multiplier": null
        }
      ]
    }
    ```
    *(Validates `pool_key` in `["gemini", "claude_gpt"]`, valid `series_key`, and `override_multiplier` either `null` or finite number in `[0.1, 20]`; returns `400 INVALID_PAYLOAD` otherwise, `401` if unauthenticated, `403` for `viewer`.)*
  - **Response `200 OK`**:
    ```json
    {
      "ok": true,
      "model_weights": [
        {
          "pool_key": "gemini",
          "series_key": "gemini-4-carbon",
          "model_label": "Gemini 4 Carbon",
          "effective_multiplier": 3,
          "auto_multiplier": 3,
          "override_multiplier": 3,
          "source": "manual_override",
          "auto_samples": 40,
          "auto_device_count": 2,
          "auto_observed_at_ms": 1796918310000
        }
      ]
    }
    ```
