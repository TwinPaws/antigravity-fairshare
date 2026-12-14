import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AUTO_UPDATE_REPO_REGEX,
  COLLECTOR_VERSION,
  DEFAULT_COLLECTOR_ROOT,
  isInsecureEndpoint,
} from './config.mjs';
import { createHttpClient } from './http-client.mjs';
import { readState, writeStateAtomic } from './state-store.mjs';

export const AUTO_UPDATE_COOLDOWN_MS = 6 * 3600 * 1000;
export const AUTO_UPDATE_HEALTH_TIMEOUT_MS = 10000;
export const AUTO_UPDATE_SCRIPT_TIMEOUT_MS = 90000;
export const MAX_AUTO_UPDATE_ERROR_LEN = 240;

const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;
const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const BEARER_REGEX = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;

export function parseSemver(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^v/i, '');
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(trimmed);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(a, b) {
  const va = parseSemver(a);
  const vb = parseSemver(b);
  if (!va || !vb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (va[i] < vb[i]) return -1;
    if (va[i] > vb[i]) return 1;
  }
  return 0;
}

export function normalizeReleaseSha256(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^sha256:/i, '').trim().toLowerCase();
  if (!SHA256_HEX_REGEX.test(cleaned)) return null;
  return cleaned;
}

export function isSafeHttpsReleaseUrl(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (!/^https:\/\//i.test(trimmed)) return false;
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) return false;

  // Reject any userinfo (including empty `@`) in authority
  const rest = trimmed.slice('https://'.length);
  const authority = rest.split(/[/?#]/)[0];
  if (!authority || authority.includes('@')) return false;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || !parsed.hostname) return false;
    if (parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function matchesAllowedRepo(releaseUrl, allowedRepo) {
  if (typeof releaseUrl !== 'string' || typeof allowedRepo !== 'string') return false;
  const trimmedUrl = releaseUrl.trim();
  const trimmedRepo = allowedRepo.trim();
  if (!AUTO_UPDATE_REPO_REGEX.test(trimmedRepo)) return false;
  if (!isSafeHttpsReleaseUrl(trimmedUrl)) return false;

  const repoPattern = new RegExp(`^https://github\\.com/${escapeRegExp(trimmedRepo)}(?:/|$)`, 'i');
  if (!repoPattern.test(trimmedUrl)) return false;

  // Also verify normalized URL href so `..` path traversal cannot escape owner/repo
  try {
    const normalizedHref = new URL(trimmedUrl).href;
    return repoPattern.test(normalizedHref);
  } catch {
    return false;
  }
}

export function sanitizeAutoUpdateError(
  raw,
  { forbiddenStrings = [], maxLength = MAX_AUTO_UPDATE_ERROR_LEN } = {}
) {
  let text = String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (!text) return 'auto-update failed';

  for (const secret of forbiddenStrings) {
    if (typeof secret !== 'string' || secret.length < 2) continue;
    text = text.split(secret).join('[REDACTED]');
  }

  text = text.replace(BEARER_REGEX, 'Bearer [REDACTED]');
  text = text.replace(EMAIL_REGEX, '[REDACTED_EMAIL]');

  if (text.length > maxLength) {
    return `${text.slice(0, Math.max(0, maxLength - 3))}...`;
  }
  return text;
}

export function detectWindowsShell({ probeRunner = null } = {}) {
  const runner = probeRunner || spawnSync;
  try {
    const res = runner('where', ['pwsh'], {
      windowsHide: true,
      timeout: 3000,
      stdio: 'ignore',
    });
    if (res && !res.error && res.status === 0) {
      return 'pwsh';
    }
  } catch {
    // Fall back to Windows PowerShell 5.1 when pwsh is unavailable
  }
  return 'powershell.exe';
}

export function buildUpdaterCommand({
  platform = process.platform,
  repoRoot,
  configFile,
  releaseDownloadUrl,
  expectedSha256,
  autoUpdateRepo = null,
  windowsShell = 'pwsh',
}) {
  if (platform === 'win32') {
    const scriptPath = path.join(repoRoot, 'scripts', 'update-windows.ps1');
    const args = [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      scriptPath,
      '-ConfigPath',
      configFile,
      '-ZipUrl',
      releaseDownloadUrl,
      '-ExpectedSha256',
      expectedSha256,
      ...(autoUpdateRepo ? ['-AllowedRepo', autoUpdateRepo] : []),
      '-SkipSync',
    ];
    return {
      command: windowsShell,
      scriptPath,
      args,
      options: {
        cwd: repoRoot,
        windowsHide: true,
        timeout: AUTO_UPDATE_SCRIPT_TIMEOUT_MS,
        encoding: 'utf8',
      },
    };
  }

  const scriptPath = path.join(repoRoot, 'scripts', 'update-unix.sh');
  const args = [
    scriptPath,
    '--config',
    configFile,
    '--zip-url',
    releaseDownloadUrl,
    '--expected-sha256',
    expectedSha256,
    ...(autoUpdateRepo ? ['--allowed-repo', autoUpdateRepo] : []),
    '--skip-sync',
  ];
  return {
    command: 'bash',
    scriptPath,
    args,
    options: {
      cwd: repoRoot,
      windowsHide: true,
      timeout: AUTO_UPDATE_SCRIPT_TIMEOUT_MS,
      encoding: 'utf8',
    },
  };
}

export async function maybeRunAutoUpdate({
  config,
  state = null,
  collectorRoot = null,
  nowMs = Date.now(),
  platform = null,
  homedir = null,
  httpClient = null,
  updaterRunner = null,
  windowsShell = null,
  probeRunner = null,
  allowGitRepo = false,
  cooldownMs = AUTO_UPDATE_COOLDOWN_MS,
  logger = null,
} = {}) {
  const resolvedHome = homedir ?? os.homedir();
  const forbiddenStrings = [
    config?.token,
    ...(Array.isArray(config?.allowedAccounts) ? config.allowedAccounts : []),
    resolvedHome,
    resolvedHome ? resolvedHome.replace(/\\/g, '/') : null,
  ].filter(Boolean);

  try {
    // Gate 1: Must be explicitly enabled, non-dryRun, non-daemon, non-ephemeral
    if (!config || config.autoUpdate !== true) {
      return { attempted: false, skippedReason: 'disabled' };
    }
    if (config.cli?.dryRun) {
      return { attempted: false, skippedReason: 'dry_run' };
    }
    if (config.cli?.daemon) {
      return { attempted: false, skippedReason: 'daemon' };
    }
    if (config.isEphemeral) {
      return { attempted: false, skippedReason: 'ephemeral' };
    }

    // Gate 2: Refuse auto-update over plaintext non-loopback HTTP endpoint
    if (config.insecureEndpoint === true || isInsecureEndpoint(config.endpoint)) {
      return { attempted: false, skippedReason: 'insecure_endpoint' };
    }

    // Gate 3: Protect developer Git checkouts from silent ZIP overwrite
    const resolvedCollectorRoot = path.resolve(
      collectorRoot || config.collectorRoot || DEFAULT_COLLECTOR_ROOT
    );
    const repoRoot = path.resolve(resolvedCollectorRoot, '..');
    if (!allowGitRepo && fs.existsSync(path.join(repoRoot, '.git'))) {
      return { attempted: false, skippedReason: 'git_repo' };
    }

    // Gate 4: Query /api/v1/health and verify latest_collector_version > current
    const baseUrl = String(config.endpoint || '').replace(/\/+$/, '');
    if (!baseUrl) {
      return { attempted: false, skippedReason: 'health_failed' };
    }

    const client =
      httpClient ||
      createHttpClient({
        proxy: config.proxy ?? null,
        timeoutMs: AUTO_UPDATE_HEALTH_TIMEOUT_MS,
        maxRetries: 1,
      });

    let healthData;
    try {
      const res = await client.requestJson({
        url: `${baseUrl}/api/v1/health`,
        method: 'GET',
      });
      healthData = res?.data;
      if (!healthData || typeof healthData !== 'object' || healthData.ok === false) {
        return { attempted: false, skippedReason: 'health_failed' };
      }
    } catch (err) {
      const sanitized = sanitizeAutoUpdateError(err?.message || 'health check failed', {
        forbiddenStrings,
      });
      if (logger && typeof logger.warn === 'function') {
        logger.warn(`[auto-update] health check failed: ${sanitized}`);
      }
      return { attempted: false, skippedReason: 'health_failed', error: sanitized };
    }

    const currentVersion = config.collectorVersion || COLLECTOR_VERSION;
    const rawRemoteVer = healthData.latest_collector_version;
    const remoteVer =
      typeof rawRemoteVer === 'string' ? rawRemoteVer.trim().replace(/^v/i, '') : '';
    const cmp = compareSemver(remoteVer, currentVersion);
    if (cmp === null || cmp <= 0) {
      return {
        attempted: false,
        skippedReason: 'up_to_date',
        currentVersion,
        remoteVersion: remoteVer || null,
      };
    }

    // Gate 5: Mandatory release_download_url (safe https://) + release_sha256 (64-hex)
    const rawReleaseUrl = healthData.release_download_url;
    const releaseDownloadUrl = typeof rawReleaseUrl === 'string' ? rawReleaseUrl.trim() : '';
    if (!releaseDownloadUrl) {
      return {
        attempted: false,
        skippedReason: 'missing_release_url',
        currentVersion,
        remoteVersion: remoteVer,
      };
    }
    if (!isSafeHttpsReleaseUrl(releaseDownloadUrl)) {
      return {
        attempted: false,
        skippedReason: 'invalid_release_url',
        currentVersion,
        remoteVersion: remoteVer,
      };
    }

    const rawSha256 = healthData.release_sha256;
    if (
      rawSha256 === null ||
      rawSha256 === undefined ||
      (typeof rawSha256 === 'string' && rawSha256.trim() === '')
    ) {
      return {
        attempted: false,
        skippedReason: 'missing_release_sha256',
        currentVersion,
        remoteVersion: remoteVer,
      };
    }
    const normalizedSha256 = normalizeReleaseSha256(rawSha256);
    if (!normalizedSha256) {
      return {
        attempted: false,
        skippedReason: 'invalid_release_sha256',
        currentVersion,
        remoteVersion: remoteVer,
      };
    }

    // Gate 6: Optional repository binding (config.autoUpdateRepo)
    if (config.autoUpdateRepo) {
      if (!matchesAllowedRepo(releaseDownloadUrl, config.autoUpdateRepo)) {
        return {
          attempted: false,
          skippedReason: 'repo_mismatch',
          currentVersion,
          remoteVersion: remoteVer,
        };
      }
    }

    // Gate 7: Failure cooldown in state.json (6 hours for same target version)
    const currentState = state ?? (config.stateFile ? readState(config.stateFile) : null) ?? {};
    if (
      currentState.lastAutoUpdateStatus === 'failed' &&
      currentState.lastAutoUpdateTargetVersion === remoteVer &&
      typeof currentState.lastAutoUpdateAttemptAtMs === 'number' &&
      Number.isFinite(currentState.lastAutoUpdateAttemptAtMs) &&
      nowMs - currentState.lastAutoUpdateAttemptAtMs < cooldownMs
    ) {
      return {
        attempted: false,
        skippedReason: 'cooldown',
        currentVersion,
        remoteVersion: remoteVer,
      };
    }

    // All 7 gates passed -> invoke platform updater script
    const effectivePlatform = platform || config.os || process.platform;
    const effectiveWindowsShell =
      effectivePlatform === 'win32'
        ? windowsShell || detectWindowsShell({ probeRunner })
        : null;
    const configFile =
      config.configFile || config.configPath || path.join(resolvedCollectorRoot, 'config.json');

    const { command, scriptPath, args, options } = buildUpdaterCommand({
      platform: effectivePlatform,
      repoRoot,
      configFile,
      releaseDownloadUrl,
      expectedSha256: normalizedSha256,
      autoUpdateRepo: config.autoUpdateRepo || null,
      windowsShell: effectiveWindowsShell || 'pwsh',
    });

    let exitCode = 1;
    let rawErrorText = '';

    if (!updaterRunner && !fs.existsSync(scriptPath)) {
      exitCode = 1;
      rawErrorText = `Updater script not found: scripts/${path.basename(scriptPath)}`;
    } else {
      const runner = updaterRunner || spawnSync;
      try {
        const res = runner(command, args, options);
        if (res && !res.error && typeof res.status === 'number') {
          exitCode = res.status;
        } else if (res && res.error) {
          exitCode = typeof res.status === 'number' && res.status !== 0 ? res.status : 1;
          rawErrorText = res.error.message || String(res.error);
        } else {
          exitCode = 1;
        }
        if (exitCode !== 0 && !rawErrorText) {
          rawErrorText =
            (res?.stderr && String(res.stderr).trim()) ||
            (res?.stdout && String(res.stdout).trim()) ||
            (res?.signal ? `terminated by ${res.signal}` : `updater exited with code ${exitCode}`);
        }
      } catch (err) {
        exitCode = 1;
        rawErrorText = err?.message || String(err);
      }
    }

    const status = exitCode === 0 ? 'ok' : 'failed';
    const sanitizedErrSlice =
      exitCode === 0
        ? null
        : sanitizeAutoUpdateError(rawErrorText, { forbiddenStrings });

    // Atomically persist auto-update telemetry into state.json
    if (config.stateFile) {
      try {
        const latestState = readState(config.stateFile) || currentState || {};
        writeStateAtomic(config.stateFile, {
          ...latestState,
          lastAutoUpdateAttemptAtMs: nowMs,
          lastAutoUpdateTargetVersion: remoteVer,
          lastAutoUpdateStatus: status,
          lastAutoUpdateError: sanitizedErrSlice,
        });
      } catch (stateErr) {
        if (logger && typeof logger.warn === 'function') {
          logger.warn(
            `[auto-update] failed to persist state: ${sanitizeAutoUpdateError(stateErr?.message, { forbiddenStrings })}`
          );
        }
      }
    }

    if (logger) {
      if (exitCode === 0 && typeof logger.log === 'function') {
        logger.log(`[auto-update] updated v${currentVersion} -> v${remoteVer} (ok)`);
      } else if (exitCode !== 0 && typeof logger.warn === 'function') {
        logger.warn(`[auto-update] failed updating to v${remoteVer}: ${sanitizedErrSlice}`);
      }
    }

    return {
      attempted: true,
      ok: exitCode === 0,
      status,
      currentVersion,
      remoteVersion: remoteVer,
      exitCode,
      error: sanitizedErrSlice,
      skippedReason: null,
    };
  } catch (err) {
    const sanitized = sanitizeAutoUpdateError(err?.message || 'unexpected error', {
      forbiddenStrings,
    });
    if (logger && typeof logger.warn === 'function') {
      logger.warn(`[auto-update] unexpected error: ${sanitized}`);
    }
    return {
      attempted: false,
      skippedReason: 'error',
      error: sanitized,
    };
  }
}
