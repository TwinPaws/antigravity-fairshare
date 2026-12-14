import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCollectOnce } from '../bin/agy-family-collect.mjs';
import {
  AUTO_UPDATE_COOLDOWN_MS,
  AUTO_UPDATE_SCRIPT_TIMEOUT_MS,
  compareSemver,
  detectWindowsShell,
  isSafeHttpsReleaseUrl,
  matchesAllowedRepo,
  maybeRunAutoUpdate,
  normalizeReleaseSha256,
  sanitizeAutoUpdateError,
} from '../lib/auto-update.mjs';
import { COLLECTOR_VERSION, resolveConfig } from '../lib/config.mjs';
import { readState, writeStateAtomic } from '../lib/state-store.mjs';

const VALID_SHA256 = 'a'.repeat(64);
const VALID_SHA256_PREFIXED = `SHA256:${'A'.repeat(32)}${'b'.repeat(32)}`;
const VALID_SHA256_NORMALIZED = `${'a'.repeat(32)}${'b'.repeat(32)}`;
const VALID_RELEASE_URL =
  'https://github.com/TwinPaws/antigravity-fairshare/releases/download/v1.5.0/antigravity-fairshare-v1.5.0.zip';

function makeFakeHttpClient(healthPayload) {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    async requestJson({ url, method }) {
      calls += 1;
      assert.equal(method, 'GET');
      assert.ok(url.endsWith('/api/v1/health'));
      if (healthPayload instanceof Error) {
        throw healthPayload;
      }
      return { status: 200, headers: {}, data: healthPayload };
    },
  };
}

function makeTempLayout(prefix = 'agy-autoupdate-test-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const collectorRoot = path.join(root, 'collector');
  fs.mkdirSync(collectorRoot, { recursive: true });
  const configFile = path.join(collectorRoot, 'config.json');
  const stateFile = path.join(collectorRoot, 'state.json');
  const lockFile = path.join(collectorRoot, '.lock');
  return { root, collectorRoot, configFile, stateFile, lockFile };
}

test('version constants and config.example.json match v1.4.0 with autoUpdate defaults', () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const collectorDir = path.resolve(testDir, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(collectorDir, 'package.json'), 'utf8'));
  const exampleCfg = JSON.parse(
    fs.readFileSync(path.join(collectorDir, 'config.example.json'), 'utf8')
  );

  assert.equal(COLLECTOR_VERSION, '1.4.0');
  assert.equal(pkg.version, '1.4.0');
  assert.equal(exampleCfg.autoUpdate, false);
  assert.equal(exampleCfg.autoUpdateRepo, null);
});

test('resolveConfig handles autoUpdate priority (CLI --no-auto-update > Env > Config) and validates autoUpdateRepo', () => {
  const tmp = makeTempLayout('agy-cfg-au-');
  try {
    fs.writeFileSync(
      tmp.configFile,
      JSON.stringify({
        endpoint: 'https://quota.example.com',
        token: 'tok-test',
        allowedAccounts: ['family@gmail.com'],
        autoUpdate: true,
        autoUpdateRepo: 'TwinPaws/antigravity-fairshare',
      }),
      'utf8'
    );

    // Default without config file -> false / null
    const defCfg = resolveConfig({
      argv: [],
      env: {},
      cwd: tmp.root,
      collectorRoot: tmp.root,
    });
    assert.equal(defCfg.autoUpdate, false);
    assert.equal(defCfg.autoUpdateRepo, null);

    // Config file enables autoUpdate & autoUpdateRepo
    const fileCfg = resolveConfig({
      argv: ['--config', tmp.configFile],
      env: {},
      cwd: tmp.root,
      collectorRoot: tmp.collectorRoot,
    });
    assert.equal(fileCfg.autoUpdate, true);
    assert.equal(fileCfg.autoUpdateRepo, 'TwinPaws/antigravity-fairshare');
    assert.equal(fileCfg.configFile, tmp.configFile);
    assert.equal(fileCfg.configPath, tmp.configFile);

    // Env false/0/no overrides config.json true
    for (const falsy of ['0', 'false', 'no']) {
      const envOff = resolveConfig({
        argv: ['--config', tmp.configFile],
        env: { AGY_FAMILY_AUTO_UPDATE: falsy },
        cwd: tmp.root,
        collectorRoot: tmp.collectorRoot,
      });
      assert.equal(envOff.autoUpdate, false, `expected false for env=${falsy}`);
    }

    // Env 1/true/yes enables autoUpdate when config omits it
    for (const truthy of ['1', 'true', 'yes']) {
      const envOn = resolveConfig({
        argv: [],
        env: {
          AGY_FAMILY_AUTO_UPDATE: truthy,
          AGY_FAMILY_AUTO_UPDATE_REPO: '  Org.Name/Repo_Name-1  ',
        },
        cwd: tmp.root,
        collectorRoot: tmp.root,
      });
      assert.equal(envOn.autoUpdate, true, `expected true for env=${truthy}`);
      assert.equal(envOn.autoUpdateRepo, 'Org.Name/Repo_Name-1');
    }

    // CLI --no-auto-update overrides both Env=true and Config=true
    const cliOff = resolveConfig({
      argv: ['--config', tmp.configFile, '--no-auto-update'],
      env: { AGY_FAMILY_AUTO_UPDATE: 'true' },
      cwd: tmp.root,
      collectorRoot: tmp.collectorRoot,
    });
    assert.equal(cliOff.autoUpdate, false);
    assert.equal(cliOff.cli.noAutoUpdate, true);

    // Invalid autoUpdateRepo throws clear configuration errors
    const invalidRepos = [
      'just-owner',
      'https://github.com/owner/repo',
      'owner/repo/extra',
      'owner/repo?foo=bar',
      '../evil',
      'owner/..',
      'bad owner/repo',
    ];
    for (const bad of invalidRepos) {
      assert.throws(
        () =>
          resolveConfig({
            argv: [],
            env: { AGY_FAMILY_AUTO_UPDATE_REPO: bad },
            cwd: tmp.root,
            collectorRoot: tmp.root,
          }),
        /Invalid autoUpdateRepo/
      );
    }

    // Non-string autoUpdateRepo in config.json throws
    const badFile = path.join(tmp.collectorRoot, 'bad-repo.json');
    fs.writeFileSync(badFile, JSON.stringify({ autoUpdateRepo: 12345 }), 'utf8');
    assert.throws(
      () =>
        resolveConfig({
          argv: ['--config', badFile],
          env: {},
          cwd: tmp.root,
          collectorRoot: tmp.collectorRoot,
        }),
      /Invalid autoUpdateRepo/
    );
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test('auto-update helper validators handle semver, sha256, safe https URL, repo lock, and error redaction', () => {
  assert.equal(compareSemver('1.5.0', '1.4.0'), 1);
  assert.equal(compareSemver('v1.4.0', '1.4.0'), 0);
  assert.equal(compareSemver('1.3.9', '1.4.0'), -1);
  assert.equal(compareSemver('invalid', '1.4.0'), null);

  assert.equal(normalizeReleaseSha256(VALID_SHA256_PREFIXED), VALID_SHA256_NORMALIZED);
  assert.equal(normalizeReleaseSha256(`  ${VALID_SHA256}  `), VALID_SHA256);
  assert.equal(normalizeReleaseSha256('abc123'), null);
  assert.equal(normalizeReleaseSha256(`${'g'.repeat(64)}`), null);
  assert.equal(normalizeReleaseSha256(null), null);

  assert.equal(isSafeHttpsReleaseUrl(VALID_RELEASE_URL), true);
  assert.equal(isSafeHttpsReleaseUrl('http://github.com/a/b/c.zip'), false);
  assert.equal(isSafeHttpsReleaseUrl('https://user:pass@github.com/a/b/c.zip'), false);
  assert.equal(isSafeHttpsReleaseUrl('https://@github.com/a/b/c.zip'), false);
  assert.equal(isSafeHttpsReleaseUrl('https://github.com/a/b\n/c.zip'), false);

  assert.equal(matchesAllowedRepo(VALID_RELEASE_URL, 'twinpaws/antigravity-fairshare'), true);
  assert.equal(
    matchesAllowedRepo('https://github.com/TwinPaws/antigravity-fairshare', 'TwinPaws/antigravity-fairshare'),
    true
  );
  assert.equal(
    matchesAllowedRepo('https://github.com/TwinPaws/antigravity-fairshare-evil/releases/a.zip', 'TwinPaws/antigravity-fairshare'),
    false
  );
  assert.equal(
    matchesAllowedRepo('https://github.com/TwinPaws/antigravity-fairshare/../evil/repo/a.zip', 'TwinPaws/antigravity-fairshare'),
    false
  );

  // Error sanitization removes token, email, homedir, and Bearer header
  const sanitized = sanitizeAutoUpdateError(
    'Failed Bearer super-secret-tok for alice@gmail.com at C:\\Users\\Alice\\file with tok-xyz',
    {
      forbiddenStrings: ['tok-xyz', 'C:\\Users\\Alice'],
    }
  );
  assert.equal(sanitized.includes('super-secret-tok'), false);
  assert.equal(sanitized.includes('alice@gmail.com'), false);
  assert.equal(sanitized.includes('C:\\Users\\Alice'), false);
  assert.equal(sanitized.includes('tok-xyz'), false);

  // detectWindowsShell prefers pwsh and falls back to powershell.exe
  assert.equal(
    detectWindowsShell({ probeRunner: () => ({ status: 0, error: null }) }),
    'pwsh'
  );
  assert.equal(
    detectWindowsShell({ probeRunner: () => ({ status: 1, error: null }) }),
    'powershell.exe'
  );
  assert.equal(
    detectWindowsShell({
      probeRunner: () => ({ status: null, error: new Error('ENOENT') }),
    }),
    'powershell.exe'
  );
});

test('maybeRunAutoUpdate enforces all 7 security gates (disabled, dryRun, daemon, ephemeral, insecure, git, version, sha256, url, repo)', async () => {
  const tmp = makeTempLayout('agy-gates-');
  try {
    const baseConfig = {
      collectorVersion: '1.4.0',
      collectorRoot: tmp.collectorRoot,
      configFile: tmp.configFile,
      stateFile: tmp.stateFile,
      endpoint: 'https://quota.example.com',
      insecureEndpoint: false,
      token: 'secret-token-123',
      allowedAccounts: ['family@gmail.com'],
      isEphemeral: false,
      proxy: null,
      autoUpdate: true,
      autoUpdateRepo: null,
      os: 'win32',
      cli: { dryRun: false, daemon: false },
    };

    const healthyUpgrade = {
      ok: true,
      latest_collector_version: '1.5.0',
      release_download_url: VALID_RELEASE_URL,
      release_sha256: VALID_SHA256,
    };

    let runnerCalls = 0;
    const noopRunner = () => {
      runnerCalls += 1;
      return { status: 0, stdout: 'ok', stderr: '' };
    };

    // Gate 1a: disabled by default
    let client = makeFakeHttpClient(healthyUpgrade);
    let res = await maybeRunAutoUpdate({
      config: { ...baseConfig, autoUpdate: false },
      httpClient: client,
      updaterRunner: noopRunner,
    });
    assert.equal(res.attempted, false);
    assert.equal(res.skippedReason, 'disabled');
    assert.equal(client.calls, 0);

    // Gate 1b: dryRun
    res = await maybeRunAutoUpdate({
      config: { ...baseConfig, cli: { dryRun: true, daemon: false } },
      httpClient: client,
      updaterRunner: noopRunner,
    });
    assert.equal(res.attempted, false);
    assert.equal(res.skippedReason, 'dry_run');

    // Gate 1c: daemon
    res = await maybeRunAutoUpdate({
      config: { ...baseConfig, cli: { dryRun: false, daemon: true } },
      httpClient: client,
      updaterRunner: noopRunner,
    });
    assert.equal(res.attempted, false);
    assert.equal(res.skippedReason, 'daemon');

    // Gate 1d: ephemeral
    res = await maybeRunAutoUpdate({
      config: { ...baseConfig, isEphemeral: true },
      httpClient: client,
      updaterRunner: noopRunner,
    });
    assert.equal(res.attempted, false);
    assert.equal(res.skippedReason, 'ephemeral');

    // Gate 2: insecureEndpoint (non-loopback plaintext http://)
    res = await maybeRunAutoUpdate({
      config: {
        ...baseConfig,
        endpoint: 'http://quota.example.com',
        insecureEndpoint: true,
      },
      httpClient: client,
      updaterRunner: noopRunner,
    });
    assert.equal(res.attempted, false);
    assert.equal(res.skippedReason, 'insecure_endpoint');
    assert.equal(client.calls, 0);

    // Gate 3a: .git directory skips silent overwrite
    const gitDir = path.join(tmp.root, '.git');
    fs.mkdirSync(gitDir);
    res = await maybeRunAutoUpdate({
      config: baseConfig,
      httpClient: client,
      updaterRunner: noopRunner,
    });
    assert.equal(res.attempted, false);
    assert.equal(res.skippedReason, 'git_repo');
    assert.equal(client.calls, 0);
    fs.rmSync(gitDir, { recursive: true, force: true });

    // Gate 3b: .git file (git worktree) also skips silent overwrite
    fs.writeFileSync(gitDir, 'gitdir: /some/path\n', 'utf8');
    res = await maybeRunAutoUpdate({
      config: baseConfig,
      httpClient: client,
      updaterRunner: noopRunner,
    });
    assert.equal(res.attempted, false);
    assert.equal(res.skippedReason, 'git_repo');

    // Gate 3c: allowGitRepo: true bypasses .git protection
    client = makeFakeHttpClient({
      ...healthyUpgrade,
      latest_collector_version: '1.4.0',
    });
    res = await maybeRunAutoUpdate({
      config: baseConfig,
      httpClient: client,
      updaterRunner: noopRunner,
      allowGitRepo: true,
    });
    assert.equal(res.attempted, false);
    assert.equal(res.skippedReason, 'up_to_date');
    assert.equal(client.calls, 1);
    fs.rmSync(gitDir, { force: true });

    // Gate 4: latest <= current skips
    for (const ver of ['1.4.0', '1.3.9', 'v1.4.0', null, 'not-semver']) {
      client = makeFakeHttpClient({ ...healthyUpgrade, latest_collector_version: ver });
      res = await maybeRunAutoUpdate({
        config: baseConfig,
        httpClient: client,
        updaterRunner: noopRunner,
      });
      assert.equal(res.attempted, false);
      assert.equal(res.skippedReason, 'up_to_date', `expected up_to_date for ${ver}`);
    }

    // Gate 4b: health network failure skips safely without throwing
    client = makeFakeHttpClient(new Error('ETIMEDOUT'));
    res = await maybeRunAutoUpdate({
      config: baseConfig,
      httpClient: client,
      updaterRunner: noopRunner,
    });
    assert.equal(res.attempted, false);
    assert.equal(res.skippedReason, 'health_failed');

    // Gate 5a: missing release_download_url
    client = makeFakeHttpClient({ ...healthyUpgrade, release_download_url: '' });
    res = await maybeRunAutoUpdate({
      config: baseConfig,
      httpClient: client,
      updaterRunner: noopRunner,
    });
    assert.equal(res.attempted, false);
    assert.equal(res.skippedReason, 'missing_release_url');

    // Gate 5b: unsafe release_download_url (http:// or userinfo)
    for (const badUrl of [
      'http://github.com/TwinPaws/antigravity-fairshare/releases/v1.5.0.zip',
      'https://user:pass@github.com/TwinPaws/antigravity-fairshare/releases/v1.5.0.zip',
    ]) {
      client = makeFakeHttpClient({ ...healthyUpgrade, release_download_url: badUrl });
      res = await maybeRunAutoUpdate({
        config: baseConfig,
        httpClient: client,
        updaterRunner: noopRunner,
      });
      assert.equal(res.attempted, false);
      assert.equal(res.skippedReason, 'invalid_release_url');
    }

    // Gate 5c: missing release_sha256
    for (const missing of [null, undefined, '', '   ']) {
      client = makeFakeHttpClient({ ...healthyUpgrade, release_sha256: missing });
      res = await maybeRunAutoUpdate({
        config: baseConfig,
        httpClient: client,
        updaterRunner: noopRunner,
      });
      assert.equal(res.attempted, false);
      assert.equal(res.skippedReason, 'missing_release_sha256');
    }

    // Gate 5d: malformed release_sha256
    for (const badSha of ['deadbeef', `sha256:${'z'.repeat(64)}`, 12345]) {
      client = makeFakeHttpClient({ ...healthyUpgrade, release_sha256: badSha });
      res = await maybeRunAutoUpdate({
        config: baseConfig,
        httpClient: client,
        updaterRunner: noopRunner,
      });
      assert.equal(res.attempted, false);
      assert.equal(res.skippedReason, 'invalid_release_sha256');
    }

    // Gate 6: autoUpdateRepo mismatch blocks
    client = makeFakeHttpClient({
      ...healthyUpgrade,
      release_download_url: 'https://github.com/EvilOrg/other-repo/releases/download/v1.5.0/a.zip',
    });
    res = await maybeRunAutoUpdate({
      config: { ...baseConfig, autoUpdateRepo: 'TwinPaws/antigravity-fairshare' },
      httpClient: client,
      updaterRunner: noopRunner,
    });
    assert.equal(res.attempted, false);
    assert.equal(res.skippedReason, 'repo_mismatch');

    // None of the blocked cases should have invoked the updater!
    assert.equal(runnerCalls, 0);
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test('maybeRunAutoUpdate constructs exact cross-platform Windows/Unix commands and passes normalized sha256 & repo', async () => {
  const tmp = makeTempLayout('agy-cmd-');
  try {
    const baseConfig = {
      collectorVersion: '1.4.0',
      collectorRoot: tmp.collectorRoot,
      configFile: tmp.configFile,
      stateFile: tmp.stateFile,
      endpoint: 'https://quota.example.com',
      insecureEndpoint: false,
      token: 'secret-token',
      allowedAccounts: ['family@gmail.com'],
      isEphemeral: false,
      proxy: null,
      autoUpdate: true,
      autoUpdateRepo: 'TwinPaws/antigravity-fairshare',
      cli: { dryRun: false, daemon: false },
    };

    const healthPayload = {
      ok: true,
      latest_collector_version: 'v1.5.0',
      release_download_url: VALID_RELEASE_URL,
      release_sha256: VALID_SHA256_PREFIXED,
    };

    // 1. Windows with pwsh available + autoUpdateRepo
    const winInvocations = [];
    const winRes = await maybeRunAutoUpdate({
      config: { ...baseConfig, os: 'win32' },
      platform: 'win32',
      nowMs: 1000000,
      httpClient: makeFakeHttpClient(healthPayload),
      probeRunner: () => ({ status: 0, error: null }),
      updaterRunner: (cmd, args, opts) => {
        winInvocations.push({ cmd, args, opts });
        return { status: 0, stdout: 'ok', stderr: '' };
      },
    });
    assert.equal(winRes.attempted, true);
    assert.equal(winRes.ok, true);
    assert.equal(winRes.status, 'ok');
    assert.equal(winInvocations.length, 1);
    assert.equal(winInvocations[0].cmd, 'pwsh');
    assert.deepEqual(winInvocations[0].args, [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      path.join(tmp.root, 'scripts', 'update-windows.ps1'),
      '-ConfigPath',
      tmp.configFile,
      '-ZipUrl',
      VALID_RELEASE_URL,
      '-ExpectedSha256',
      VALID_SHA256_NORMALIZED,
      '-AllowedRepo',
      'TwinPaws/antigravity-fairshare',
      '-SkipSync',
    ]);
    assert.deepEqual(winInvocations[0].opts, {
      cwd: tmp.root,
      windowsHide: true,
      timeout: AUTO_UPDATE_SCRIPT_TIMEOUT_MS,
      encoding: 'utf8',
    });

    // 2. Windows fallback to powershell.exe when pwsh is missing, without autoUpdateRepo
    const psFallbackInvocations = [];
    const psRes = await maybeRunAutoUpdate({
      config: { ...baseConfig, os: 'win32', autoUpdateRepo: null },
      platform: 'win32',
      nowMs: 1000100,
      httpClient: makeFakeHttpClient(healthPayload),
      probeRunner: () => ({ status: 1, error: null }),
      updaterRunner: (cmd, args, opts) => {
        psFallbackInvocations.push({ cmd, args, opts });
        return { status: 0, stdout: 'ok', stderr: '' };
      },
    });
    assert.equal(psRes.ok, true);
    assert.equal(psFallbackInvocations[0].cmd, 'powershell.exe');
    assert.equal(psFallbackInvocations[0].args.includes('-AllowedRepo'), false);
    assert.equal(psFallbackInvocations[0].args.includes('-ExpectedSha256'), true);
    assert.equal(psFallbackInvocations[0].args.includes('-SkipSync'), true);
    assert.equal(psFallbackInvocations[0].opts.windowsHide, true);

    // 3. macOS (darwin) with autoUpdateRepo
    const macInvocations = [];
    const macRes = await maybeRunAutoUpdate({
      config: { ...baseConfig, os: 'darwin' },
      platform: 'darwin',
      nowMs: 1000200,
      httpClient: makeFakeHttpClient(healthPayload),
      updaterRunner: (cmd, args, opts) => {
        macInvocations.push({ cmd, args, opts });
        return { status: 0, stdout: 'ok', stderr: '' };
      },
    });
    assert.equal(macRes.ok, true);
    assert.equal(macInvocations[0].cmd, 'bash');
    assert.deepEqual(macInvocations[0].args, [
      path.join(tmp.root, 'scripts', 'update-unix.sh'),
      '--config',
      tmp.configFile,
      '--zip-url',
      VALID_RELEASE_URL,
      '--expected-sha256',
      VALID_SHA256_NORMALIZED,
      '--allowed-repo',
      'TwinPaws/antigravity-fairshare',
      '--skip-sync',
    ]);
    assert.deepEqual(macInvocations[0].opts, {
      cwd: tmp.root,
      windowsHide: true,
      timeout: AUTO_UPDATE_SCRIPT_TIMEOUT_MS,
      encoding: 'utf8',
    });

    // 4. Linux without autoUpdateRepo
    const linuxInvocations = [];
    const linuxRes = await maybeRunAutoUpdate({
      config: { ...baseConfig, os: 'linux', autoUpdateRepo: null },
      platform: 'linux',
      nowMs: 1000300,
      httpClient: makeFakeHttpClient(healthPayload),
      updaterRunner: (cmd, args, opts) => {
        linuxInvocations.push({ cmd, args, opts });
        return { status: 0, stdout: 'ok', stderr: '' };
      },
    });
    assert.equal(linuxRes.ok, true);
    assert.equal(linuxInvocations[0].cmd, 'bash');
    assert.equal(linuxInvocations[0].args.includes('--allowed-repo'), false);
    assert.equal(linuxInvocations[0].args.includes('--expected-sha256'), true);
    assert.equal(linuxInvocations[0].args.includes('--skip-sync'), true);
    assert.equal(linuxInvocations[0].opts.windowsHide, true);

    // State recorded 'ok'
    const saved = readState(tmp.stateFile);
    assert.equal(saved.lastAutoUpdateStatus, 'ok');
    assert.equal(saved.lastAutoUpdateTargetVersion, '1.5.0');
    assert.equal(saved.lastAutoUpdateAttemptAtMs, 1000300);
    assert.equal(saved.lastAutoUpdateError, null);
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test('runCollectOnce runs auto-update while holding lock, isolates failure, enforces 6h cooldown, and retries after 6h', async () => {
  const tmp = makeTempLayout('agy-e2e-au-');
  const fakeHome = path.join(tmp.root, 'fake-home');
  fs.mkdirSync(fakeHome, { recursive: true });

  fs.writeFileSync(
    tmp.configFile,
    JSON.stringify({
      endpoint: 'https://placeholder.invalid',
      token: 'super-secret-member-token-999',
      allowedAccounts: ['secret.member@gmail.com'],
      source: 'cli-fallback',
      autoUpdate: true,
      autoUpdateRepo: 'TwinPaws/antigravity-fairshare',
    }),
    'utf8'
  );

  let healthVersion = '1.5.0';
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/api/v1/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            version: '1.4.0',
            latest_collector_version: healthVersion,
            release_download_url: VALID_RELEASE_URL,
            release_sha256: VALID_SHA256,
          })
        );
        return;
      }
      if (req.url === '/api/v1/ingest') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            member_id: 'family-member',
            device_id: body.device.device_id,
            hours_upserted: 0,
            models_upserted: 0,
            pools_updated: [],
            cycles_opened: [],
            server_time_ms: Date.now(),
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const loopbackEndpoint = `http://127.0.0.1:${port}`;

  try {
    const baseEnv = {
      AGY_FAMILY_ENDPOINT: loopbackEndpoint,
      AGY_FAMILY_STATE_FILE: tmp.stateFile,
      AGY_FAMILY_LOCK_FILE: tmp.lockFile,
    };

    const t0 = Date.parse('2026-12-14T10:00:00Z');
    let runnerCallCount = 0;
    let lockHeldDuringUpdate = false;

    // 1. First sync: updater FAILS (exit 1 with sensitive info in stderr),
    //    but runCollectOnce STILL returns ok: true and holds lock during update!
    const res1 = await runCollectOnce({
      argv: ['--once', '--config', tmp.configFile],
      env: baseEnv,
      cwd: tmp.root,
      homedir: fakeHome,
      platform: 'win32',
      collectorRoot: tmp.collectorRoot,
      nowMs: t0,
      logger: null,
      windowsShell: 'pwsh',
      updaterRunner: () => {
        runnerCallCount += 1;
        lockHeldDuringUpdate = fs.existsSync(tmp.lockFile);
        return {
          status: 1,
          stdout: '',
          stderr: `SHA-256 mismatch for secret.member@gmail.com token=super-secret-member-token-999 at ${fakeHome}`,
        };
      },
    });

    assert.equal(res1.ok, true);
    assert.equal(lockHeldDuringUpdate, true);
    assert.equal(fs.existsSync(tmp.lockFile), false, 'lock must be released after runCollectOnce');
    assert.equal(runnerCallCount, 1);
    assert.equal(res1.autoUpdate.attempted, true);
    assert.equal(res1.autoUpdate.ok, false);
    assert.equal(res1.autoUpdate.status, 'failed');

    const stateAfterFail = readState(tmp.stateFile);
    assert.equal(stateAfterFail.lastSuccessAtMs, t0);
    assert.equal(stateAfterFail.lastAutoUpdateAttemptAtMs, t0);
    assert.equal(stateAfterFail.lastAutoUpdateTargetVersion, '1.5.0');
    assert.equal(stateAfterFail.lastAutoUpdateStatus, 'failed');
    assert.equal(typeof stateAfterFail.lastAutoUpdateError, 'string');
    assert.equal(stateAfterFail.lastAutoUpdateError.includes('super-secret-member-token-999'), false);
    assert.equal(stateAfterFail.lastAutoUpdateError.includes('secret.member@gmail.com'), false);
    assert.equal(stateAfterFail.lastAutoUpdateError.includes(fakeHome), false);

    // 2. Second sync within 6h (5h59m later): MUST hit cooldown and NOT call updaterRunner
    const res2 = await runCollectOnce({
      argv: ['--once', '--config', tmp.configFile],
      env: baseEnv,
      cwd: tmp.root,
      homedir: fakeHome,
      platform: 'win32',
      collectorRoot: tmp.collectorRoot,
      nowMs: t0 + AUTO_UPDATE_COOLDOWN_MS - 60000,
      logger: null,
      windowsShell: 'pwsh',
      updaterRunner: () => {
        runnerCallCount += 1;
        return { status: 0, stdout: 'should-not-run', stderr: '' };
      },
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.autoUpdate.attempted, false);
    assert.equal(res2.autoUpdate.skippedReason, 'cooldown');
    assert.equal(runnerCallCount, 1);

    // 3. Third sync after 6h cooldown expires: retries and succeeds!
    const tRetry = t0 + AUTO_UPDATE_COOLDOWN_MS;
    const res3 = await runCollectOnce({
      argv: ['--once', '--config', tmp.configFile],
      env: baseEnv,
      cwd: tmp.root,
      homedir: fakeHome,
      platform: 'win32',
      collectorRoot: tmp.collectorRoot,
      nowMs: tRetry,
      logger: null,
      windowsShell: 'pwsh',
      updaterRunner: () => {
        runnerCallCount += 1;
        return { status: 0, stdout: 'updated', stderr: '' };
      },
    });
    assert.equal(res3.ok, true);
    assert.equal(res3.autoUpdate.attempted, true);
    assert.equal(res3.autoUpdate.ok, true);
    assert.equal(res3.autoUpdate.status, 'ok');
    assert.equal(runnerCallCount, 2);

    const stateAfterOk = readState(tmp.stateFile);
    assert.equal(stateAfterOk.lastSuccessAtMs, tRetry);
    assert.equal(stateAfterOk.lastAutoUpdateAttemptAtMs, tRetry);
    assert.equal(stateAfterOk.lastAutoUpdateTargetVersion, '1.5.0');
    assert.equal(stateAfterOk.lastAutoUpdateStatus, 'ok');
    assert.equal(stateAfterOk.lastAutoUpdateError, null);

    // 4. --no-auto-update disables auto-update even when config.json has autoUpdate: true
    const resDisabled = await runCollectOnce({
      argv: ['--once', '--config', tmp.configFile, '--no-auto-update'],
      env: baseEnv,
      cwd: tmp.root,
      homedir: fakeHome,
      platform: 'win32',
      collectorRoot: tmp.collectorRoot,
      nowMs: tRetry + 60000,
      logger: null,
      windowsShell: 'pwsh',
      updaterRunner: () => {
        runnerCallCount += 1;
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(resDisabled.ok, true);
    assert.equal(resDisabled.autoUpdate.attempted, false);
    assert.equal(resDisabled.autoUpdate.skippedReason, 'disabled');
    assert.equal(runnerCallCount, 2);

    // 5. New target version (1.5.1) bypasses cooldown for failed 1.5.0
    writeStateAtomic(tmp.stateFile, {
      ...stateAfterFail,
      lastAutoUpdateAttemptAtMs: tRetry + 120000,
      lastAutoUpdateTargetVersion: '1.5.0',
      lastAutoUpdateStatus: 'failed',
      lastAutoUpdateError: 'prev failure',
    });
    healthVersion = '1.5.1';
    const resNewVer = await runCollectOnce({
      argv: ['--once', '--config', tmp.configFile],
      env: baseEnv,
      cwd: tmp.root,
      homedir: fakeHome,
      platform: 'linux',
      collectorRoot: tmp.collectorRoot,
      nowMs: tRetry + 180000,
      logger: null,
      updaterRunner: () => {
        runnerCallCount += 1;
        return { status: 0, stdout: 'updated to 1.5.1', stderr: '' };
      },
    });
    assert.equal(resNewVer.ok, true);
    assert.equal(resNewVer.autoUpdate.attempted, true);
    assert.equal(resNewVer.autoUpdate.ok, true);
    assert.equal(resNewVer.autoUpdate.remoteVersion, '1.5.1');
    assert.equal(runnerCallCount, 3);
  } finally {
    server.close();
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});
