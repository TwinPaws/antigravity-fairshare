import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const COLLECTOR_VERSION = '1.4.0';
export const SCHEMA_VERSION = 1;
export const DEFAULT_ENDPOINT = 'https://quota.example.com';
export const DEFAULT_TIMEZONE = 'Asia/Shanghai';
export const DEFAULT_TRACKING_START_AT = '2026-12-10T00:00:00+08:00';
export const DEFAULT_TRACKING_START_MS = 1796832000000;
export const DEFAULT_SYNC_DAYS = 7;
export const QUOTA_STALE_MS = 21600000; // 6 hours
export const UTC8_OFFSET_MS = 8 * 3600 * 1000;
export const DEVICE_ID_REGEX = /^[a-zA-Z0-9._-]{3,64}$/;
export const AUTO_UPDATE_REPO_REGEX = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_COLLECTOR_ROOT = path.resolve(MODULE_DIR, '..');

const BOOLEAN_FLAGS = new Set([
  'once',
  'daemon',
  'dry-run',
  'ephemeral',
  'copy-db',
  'help',
  'json',
  'offline',
  'show-accounts',
  'no-auto-update',
]);

const VALUE_FLAGS = new Set([
  'interval',
  'jitter',
  'backfill',
  'since',
  'source',
  'config',
  'endpoint',
  'token',
  'accounts',
  'device-id',
  'device-label',
  'proxy',
  'plugin-dir',
  'data-dir',
  'state-file',
  'lock-file',
  'output',
  'min-timestamp-ms',
  'tracking-start-at',
  'sync-days',
  'ephemeral-id-file',
]);

export function normalizeEmail(value) {
  return String(value ?? '').trim().toLowerCase();
}

export function normalizeAccountList(input) {
  if (!input) return [];
  const rawList = Array.isArray(input)
    ? input
    : String(input).split(/[,;\s]+/);
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const email = normalizeEmail(item);
    if (email && !seen.has(email)) {
      seen.add(email);
      out.push(email);
    }
  }
  return out;
}

export function isInsecureEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || !endpoint.trim()) return false;
  try {
    const u = new URL(endpoint.trim());
    if (u.protocol !== 'http:') return false;
    const host = u.hostname.toLowerCase();
    return host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]' && host !== '::1';
  } catch {
    return false;
  }
}

export function normalizeOs(platform = process.platform) {
  if (platform === 'win32') return 'win32';
  if (platform === 'darwin') return 'darwin';
  return 'linux';
}

export function sanitizeDeviceId(raw) {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (DEVICE_ID_REGEX.test(cleaned)) {
    return cleaned;
  }
  return null;
}

export function normalizeAutoUpdateRepo(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new Error('Invalid autoUpdateRepo: expected "owner/repo" string or null');
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!AUTO_UPDATE_REPO_REGEX.test(trimmed)) {
    throw new Error(
      `Invalid autoUpdateRepo "${trimmed}". Expected "owner/repo" matching ${AUTO_UPDATE_REPO_REGEX}`
    );
  }
  const [owner, repo] = trimmed.split('/');
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') {
    throw new Error(
      `Invalid autoUpdateRepo "${trimmed}". Owner and repository names cannot be "." or ".."`
    );
  }
  return trimmed;
}

function parseBooleanValue(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true;
    if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false;
  }
  return undefined;
}

function parseTimestampMs(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.floor(raw);
  }
  const str = String(raw).trim();
  if (/^\d+$/.test(str)) {
    const num = Number(str);
    if (Number.isFinite(num) && num >= 0) return Math.floor(num);
  }
  // If bare YYYY-MM-DD, interpret as Asia/Shanghai midnight
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    const parsed = Date.parse(`${str}T00:00:00+08:00`);
    if (Number.isFinite(parsed)) return parsed;
  }
  const parsed = Date.parse(str);
  if (Number.isFinite(parsed)) return parsed;
  return undefined;
}

function formatUtc8Ymd(nowMs = Date.now()) {
  const d = new Date(nowMs + UTC8_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}

export function getOrCreateEphemeralDeviceId({
  idFile = path.join(os.tmpdir(), 'agy-family-device-id'),
  nowMs = Date.now(),
} = {}) {
  try {
    if (fs.existsSync(idFile)) {
      const existing = sanitizeDeviceId(fs.readFileSync(idFile, 'utf8'));
      if (existing) return existing;
    }
  } catch {
    // Fall through to generate a fresh ephemeral device ID
  }
  const hex = crypto.randomBytes(3).toString('hex');
  const generated = `colab-${formatUtc8Ymd(nowMs)}-${hex}`;
  try {
    fs.mkdirSync(path.dirname(idFile), { recursive: true });
    fs.writeFileSync(idFile, `${generated}\n`, 'utf8');
  } catch {
    // Best-effort cache in tmpdir
  }
  return generated;
}

export function generatePersistentDeviceId(platform = process.platform) {
  const osName = normalizeOs(platform);
  const prefix = osName === 'win32' ? 'win' : osName === 'darwin' ? 'mac' : 'linux';
  const hex = crypto.randomBytes(4).toString('hex');
  return `${prefix}-${hex}`;
}

export function defaultDeviceLabel({ isEphemeral, osName }) {
  if (isEphemeral) return 'Colab (Ubuntu)';
  if (osName === 'win32') return 'Windows-PC';
  if (osName === 'darwin') return 'Mac';
  return 'Linux-Host';
}

export function parseCliArgs(argv = []) {
  const args = {};
  const positional = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '-h' || token === '--help') {
      args.help = true;
      continue;
    }
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }

    const eqIdx = token.indexOf('=');
    let key;
    let inlineVal;
    if (eqIdx !== -1) {
      key = token.slice(2, eqIdx);
      inlineVal = token.slice(eqIdx + 1);
    } else {
      key = token.slice(2);
    }

    if (BOOLEAN_FLAGS.has(key)) {
      args[key] = inlineVal !== undefined ? (parseBooleanValue(inlineVal) ?? true) : true;
      continue;
    }

    if (VALUE_FLAGS.has(key)) {
      if (inlineVal !== undefined) {
        args[key] = inlineVal;
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        args[key] = argv[i + 1];
        i += 1;
      } else {
        throw new Error(`Missing value for CLI flag --${key}`);
      }
      continue;
    }

    throw new Error(`Unknown CLI flag: --${key}`);
  }

  return { flags: args, positional };
}

function readJsonFileSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function readUsageMonitorVersion(pluginDir) {
  if (!pluginDir) return null;
  for (const name of ['package.json', 'plugin.json', 'manifest.json']) {
    const parsed = readJsonFileSafe(path.join(pluginDir, name));
    if (parsed && typeof parsed.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim().slice(0, 64);
    }
  }
  return null;
}

export function discoverUsageMonitorPaths({
  pluginDir = null,
  dataDir = null,
  env = process.env,
  homedir = os.homedir(),
} = {}) {
  const geminiBase = env.ANTIGRAVITY_GEMINI_DIR
    ? path.resolve(env.ANTIGRAVITY_GEMINI_DIR)
    : path.join(homedir, '.gemini');

  const resolvedPluginDir = pluginDir
    ? path.resolve(pluginDir)
    : env.AGY_FAMILY_PLUGIN_DIR
      ? path.resolve(env.AGY_FAMILY_PLUGIN_DIR)
      : path.join(geminiBase, 'config', 'plugins', 'usage-monitor');

  const candidates = [];
  const addCandidate = (dir) => {
    if (!dir) return;
    const resolved = path.resolve(dir);
    if (!candidates.includes(resolved)) candidates.push(resolved);
  };

  if (dataDir) addCandidate(dataDir);
  if (env.USAGE_MONITOR_DATA_DIR) addCandidate(env.USAGE_MONITOR_DATA_DIR);
  addCandidate(path.join(geminiBase, 'antigravity', 'sidecar_data', 'usage-monitor', 'panel', 'data'));
  addCandidate(path.join(geminiBase, 'antigravity', 'sidecar_data', 'usage-monitor', 'data'));
  addCandidate(path.join(geminiBase, 'antigravity-ide', 'sidecar_data', 'usage-monitor', 'panel', 'data'));
  addCandidate(path.join(geminiBase, 'antigravity-cli', 'sidecar_data', 'usage-monitor', 'panel', 'data'));

  let chosenDataDir = null;
  // Pass 1: First candidate containing trajectory_store.sqlite or account_quota_history.json
  for (const candidate of candidates) {
    try {
      if (
        fs.existsSync(path.join(candidate, 'trajectory_store.sqlite')) ||
        fs.existsSync(path.join(candidate, 'account_quota_history.json'))
      ) {
        chosenDataDir = candidate;
        break;
      }
    } catch {
      // Ignore permission/stat errors on inaccessible paths
    }
  }

  // Pass 2: First existing candidate directory
  if (!chosenDataDir) {
    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
          chosenDataDir = candidate;
          break;
        }
      } catch {
        // Ignore
      }
    }
  }

  // Pass 3: Default to primary candidate
  if (!chosenDataDir) {
    chosenDataDir = candidates[0];
  }

  return {
    geminiBase,
    pluginDir: resolvedPluginDir,
    pluginDirExists: fs.existsSync(resolvedPluginDir),
    dataDir: chosenDataDir,
    dataDirExists: fs.existsSync(chosenDataDir),
    dataDirCandidates: candidates,
    dbPath: path.join(chosenDataDir, 'trajectory_store.sqlite'),
    quotaHistoryPath: path.join(chosenDataDir, 'account_quota_history.json'),
    cliStatusSnapshotPath: path.join(chosenDataDir, 'cli-status-snapshot.json'),
    remotePricingPath: path.join(chosenDataDir, 'remote_pricing_cache.json'),
    pluginPricingPath: path.join(resolvedPluginDir, 'pricing-catalog.json'),
    usageMonitorVersion: readUsageMonitorVersion(resolvedPluginDir),
  };
}

export function resolveConfig({
  argv = [],
  env = process.env,
  cwd = process.cwd(),
  homedir = os.homedir(),
  platform = process.platform,
  collectorRoot = DEFAULT_COLLECTOR_ROOT,
  existingState = null,
  nowMs = Date.now(),
} = {}) {
  const { flags } = parseCliArgs(argv);

  // Locate config file (CLI > env > collectorRoot/config.json > cwd/config.json)
  let configPath = null;
  let explicitConfig = false;
  if (flags.config) {
    configPath = path.resolve(cwd, flags.config);
    explicitConfig = true;
  } else if (env.AGY_FAMILY_CONFIG) {
    configPath = path.resolve(cwd, env.AGY_FAMILY_CONFIG);
    explicitConfig = true;
  } else {
    const defaultCandidates = [
      path.join(collectorRoot, 'config.json'),
      path.join(cwd, 'config.json'),
    ];
    for (const candidate of defaultCandidates) {
      if (fs.existsSync(candidate)) {
        configPath = candidate;
        break;
      }
    }
  }

  let fileConfig = {};
  if (configPath) {
    if (!fs.existsSync(configPath)) {
      if (explicitConfig) {
        throw new Error(`Config file not found: ${configPath}`);
      }
    } else {
      const raw = fs.readFileSync(configPath, 'utf8');
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Config file root must be a JSON object');
        }
        fileConfig = parsed;
      } catch (err) {
        throw new Error(`Failed to parse config file ${configPath}: ${err.message}`);
      }
    }
  }

  const pick = (...vals) => {
    for (const v of vals) {
      if (v !== undefined && v !== null && v !== '') return v;
    }
    return undefined;
  };

  const osName = normalizeOs(platform);

  // Ephemeral mode: CLI --ephemeral > AGY_FAMILY_DEVICE_MODE > config.ephemeral > false
  const envDeviceMode = String(env.AGY_FAMILY_DEVICE_MODE ?? '').trim().toLowerCase();
  const isEphemeral = Boolean(
    flags.ephemeral !== undefined
      ? flags.ephemeral
      : envDeviceMode === 'ephemeral'
        ? true
        : envDeviceMode === 'persistent'
          ? false
          : parseBooleanValue(fileConfig.ephemeral) ?? false
  );

  // Endpoint
  const rawEndpoint = pick(
    flags.endpoint,
    env.AGY_FAMILY_ENDPOINT,
    fileConfig.endpoint,
    DEFAULT_ENDPOINT
  );
  const endpoint = String(rawEndpoint).replace(/\/+$/, '');

  // Token
  const token = pick(flags.token, env.AGY_FAMILY_TOKEN, fileConfig.token) || '';

  // Allowed accounts
  const rawAccounts =
    flags.accounts !== undefined
      ? flags.accounts
      : env.AGY_FAMILY_ACCOUNTS !== undefined && env.AGY_FAMILY_ACCOUNTS !== ''
        ? env.AGY_FAMILY_ACCOUNTS
        : fileConfig.allowedAccounts;
  const allowedAccounts = normalizeAccountList(rawAccounts);

  // Source mode: auto | sqlite | cli-fallback
  const rawSource = String(
    pick(flags.source, env.AGY_FAMILY_SOURCE, fileConfig.source, 'auto')
  )
    .trim()
    .toLowerCase();
  const source = ['auto', 'sqlite', 'cli-fallback'].includes(rawSource)
    ? rawSource
    : (() => {
        throw new Error(`Invalid --source value "${rawSource}". Expected: auto | sqlite | cli-fallback`);
      })();

  // Copy DB flag
  const copyDb = Boolean(
    flags['copy-db'] !== undefined
      ? flags['copy-db']
      : parseBooleanValue(env.AGY_FAMILY_COPY_DB) !== undefined
        ? parseBooleanValue(env.AGY_FAMILY_COPY_DB)
        : parseBooleanValue(fileConfig.copyDb) ?? false
  );

  // Tracking start / minTimestampMs
  const minTimestampMs =
    parseTimestampMs(flags['min-timestamp-ms']) ??
    parseTimestampMs(flags['tracking-start-at']) ??
    parseTimestampMs(env.AGY_FAMILY_MIN_TIMESTAMP_MS) ??
    parseTimestampMs(env.AGY_FAMILY_TRACKING_START_AT) ??
    parseTimestampMs(fileConfig.minTimestampMs) ??
    parseTimestampMs(fileConfig.trackingStartAt) ??
    DEFAULT_TRACKING_START_MS;

  // Sync days
  const rawSyncDays = pick(flags['sync-days'], env.AGY_FAMILY_SYNC_DAYS, fileConfig.syncDays, DEFAULT_SYNC_DAYS);
  const syncDays = Math.max(1, Math.min(365, Math.floor(Number(rawSyncDays) || DEFAULT_SYNC_DAYS)));

  // Proxy (null disables explicit config proxy and falls back to env/OS)
  const proxy = pick(flags.proxy, env.AGY_FAMILY_PROXY, fileConfig.proxy) || null;

  // Auto-update: CLI --no-auto-update > AGY_FAMILY_AUTO_UPDATE > config.autoUpdate > false
  const envAutoUpdate = parseBooleanValue(env.AGY_FAMILY_AUTO_UPDATE);
  const autoUpdate = Boolean(
    flags['no-auto-update']
      ? false
      : envAutoUpdate !== undefined
        ? envAutoUpdate
        : parseBooleanValue(fileConfig.autoUpdate) ?? false
  );

  // Auto-update repo binding: AGY_FAMILY_AUTO_UPDATE_REPO > config.autoUpdateRepo > null
  const rawAutoUpdateRepo =
    env.AGY_FAMILY_AUTO_UPDATE_REPO !== undefined && String(env.AGY_FAMILY_AUTO_UPDATE_REPO).trim() !== ''
      ? env.AGY_FAMILY_AUTO_UPDATE_REPO
      : fileConfig.autoUpdateRepo;
  const autoUpdateRepo = normalizeAutoUpdateRepo(rawAutoUpdateRepo);

  // Ephemeral device id file
  const ephemeralIdFile = pick(
    flags['ephemeral-id-file'],
    env.AGY_FAMILY_EPHEMERAL_ID_FILE,
    path.join(os.tmpdir(), 'agy-family-device-id')
  );

  // Device ID resolution
  const explicitDeviceIdRaw = pick(flags['device-id'], env.AGY_FAMILY_DEVICE_ID, fileConfig.deviceId);
  let deviceId;
  let deviceIdGenerated = false;
  if (explicitDeviceIdRaw) {
    const sanitized = sanitizeDeviceId(explicitDeviceIdRaw);
    if (!sanitized) {
      throw new Error(`Invalid device_id "${explicitDeviceIdRaw}". Must match ${DEVICE_ID_REGEX}`);
    }
    deviceId = sanitized;
  } else if (isEphemeral) {
    deviceId = getOrCreateEphemeralDeviceId({ idFile: ephemeralIdFile, nowMs });
    deviceIdGenerated = true;
  } else if (existingState?.deviceId && sanitizeDeviceId(existingState.deviceId)) {
    deviceId = sanitizeDeviceId(existingState.deviceId);
  } else {
    deviceId = generatePersistentDeviceId(platform);
    deviceIdGenerated = true;
  }

  // Device Label
  const rawDeviceLabel = String(
    pick(
      flags['device-label'],
      env.AGY_FAMILY_DEVICE_LABEL,
      fileConfig.deviceLabel,
      defaultDeviceLabel({ isEphemeral, osName })
    )
  )
    .trim()
    .slice(0, 64);
  const deviceLabel = rawDeviceLabel || defaultDeviceLabel({ isEphemeral, osName });

  // State file and lock file
  const stateFile = path.resolve(
    cwd,
    pick(
      flags['state-file'],
      env.AGY_FAMILY_STATE_FILE,
      fileConfig.stateFile,
      isEphemeral
        ? path.join(os.tmpdir(), `agy-family-state-${deviceId}.json`)
        : path.join(collectorRoot, 'state.json')
    )
  );

  const lockFile = path.resolve(
    cwd,
    pick(
      flags['lock-file'],
      env.AGY_FAMILY_LOCK_FILE,
      fileConfig.lockFile,
      isEphemeral
        ? path.join(os.tmpdir(), `agy-family-${deviceId}.lock`)
        : path.join(collectorRoot, '.lock')
    )
  );

  // Discover usage-monitor paths
  const paths = discoverUsageMonitorPaths({
    pluginDir: pick(flags['plugin-dir'], env.AGY_FAMILY_PLUGIN_DIR, fileConfig.pluginDir) || null,
    dataDir: pick(flags['data-dir'], env.USAGE_MONITOR_DATA_DIR, fileConfig.dataDir) || null,
    env,
    homedir,
  });

  // Backfill / since / daemon / interval / jitter / dry-run
  let backfill = null;
  if (flags.backfill !== undefined) {
    const bf = String(flags.backfill).trim().toLowerCase();
    if (bf === 'all') {
      backfill = 'all';
    } else {
      const days = Number(bf);
      if (!Number.isFinite(days) || days < 1) {
        throw new Error(`Invalid --backfill value "${flags.backfill}". Expected positive integer or "all"`);
      }
      backfill = Math.floor(days);
    }
  }

  let sinceMs = null;
  if (flags.since !== undefined) {
    const parsedSince = parseTimestampMs(flags.since);
    if (parsedSince === undefined) {
      throw new Error(`Invalid --since date "${flags.since}". Expected YYYY-MM-DD or ISO-8601 timestamp`);
    }
    sinceMs = parsedSince;
  }

  const daemon = Boolean(flags.daemon);
  const once = flags.once !== undefined ? Boolean(flags.once) : !daemon;
  const dryRun = Boolean(flags['dry-run']);
  const intervalSec = Math.max(
    10,
    Math.floor(Number(pick(flags.interval, env.AGY_FAMILY_INTERVAL_SEC, 600)) || 600)
  );
  const jitterExplicit =
    flags.jitter !== undefined ||
    (env.AGY_FAMILY_JITTER_SEC !== undefined && env.AGY_FAMILY_JITTER_SEC !== '');
  const defaultJitterSec = daemon ? 30 : 0;
  const jitterSec = Math.max(
    0,
    Math.floor(
      flags.jitter !== undefined
        ? Number(flags.jitter)
        : env.AGY_FAMILY_JITTER_SEC !== undefined && env.AGY_FAMILY_JITTER_SEC !== ''
          ? Number(env.AGY_FAMILY_JITTER_SEC)
          : defaultJitterSec
    ) || 0
  );

  const outputPath = flags.output ? path.resolve(cwd, flags.output) : null;
  const dryRunOutputDir = fileConfig.dryRunOutputDir
    ? path.resolve(cwd, fileConfig.dryRunOutputDir)
    : null;

  const insecureEndpoint = isInsecureEndpoint(endpoint);
  const warnings = insecureEndpoint ? ['insecure_endpoint'] : [];

  return {
    collectorVersion: COLLECTOR_VERSION,
    collectorRoot,
    configPath,
    configFile: configPath,
    configSource: configPath ? 'file+env+cli' : 'env+cli',
    endpoint,
    insecureEndpoint,
    warnings,
    token,
    allowedAccounts,
    deviceId,
    deviceIdGenerated,
    deviceLabel,
    os: osName,
    isEphemeral,
    timezone: DEFAULT_TIMEZONE,
    minTimestampMs,
    syncDays,
    source,
    copyDb,
    proxy,
    autoUpdate,
    autoUpdateRepo,
    stateFile,
    lockFile,
    paths,
    cli: {
      help: Boolean(flags.help),
      once,
      daemon,
      dryRun,
      intervalSec,
      jitterSec,
      jitterExplicit,
      backfill,
      sinceMs,
      outputPath,
      dryRunOutputDir,
      json: Boolean(flags.json),
      offline: Boolean(flags.offline),
      showAccounts: Boolean(flags['show-accounts']),
      noAutoUpdate: Boolean(flags['no-auto-update']),
    },
  };
}
