#!/usr/bin/env node
/**
 * Antigravity Family Quota Monitor — Zero-Dependency Member & Token Manager CLI
 *
 * Usage:
 *   node scripts/manage-members.mjs create --id hajimi --name "哈基米" --color "#3b82f6" [--shares 5] [--email "user@gmail.com"] [--apply] [--remote]
 *   node scripts/manage-members.mjs list [--local | --remote]
 *   node scripts/manage-members.mjs rotate --id hajimi [--apply] [--remote]
 *   node scripts/manage-members.mjs deactivate --id hajimi [--apply] [--remote]
 *   node scripts/manage-members.mjs activate --id hajimi [--apply] [--remote]
 *   node scripts/manage-members.mjs viewer-token
 *   node scripts/manage-members.mjs admin-token
 */

import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ENDPOINT = 'https://quota.example.com';
const DEFAULT_DB_NAME = 'agy-family-quota-db';
const DEFAULT_COLOR = '#3b82f6';
const DEFAULT_SHARES = 5;
const DEFAULT_TRACKING_START = '2026-12-10T00:00:00+08:00';
const MEMBER_ID_RE = /^[a-z0-9_-]{2,32}$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workerRoot = path.resolve(__dirname, '..');

function sqlEscape(str) {
  return String(str).replace(/'/g, "''");
}

export function generateToken(prefix = 'agy_mem') {
  return `${prefix}_${crypto.randomBytes(24).toString('base64url')}`;
}

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

export function buildMemberConfig({
  memberId,
  displayName,
  token,
  endpoint = DEFAULT_ENDPOINT,
  emails = [],
  deviceLabel = '',
}) {
  return {
    endpoint,
    token,
    timezone: 'Asia/Shanghai',
    trackingStartAt: DEFAULT_TRACKING_START,
    allowedAccounts: emails.length > 0 ? emails : ['REPLACE_WITH_FAMILY_EMAIL'],
    deviceLabel: deviceLabel || `${displayName || memberId}-PC`,
    syncDays: 7,
    proxy: null,
  };
}

export function buildCreateMemberSql({
  memberId,
  displayName,
  avatarColor,
  quotaShares = DEFAULT_SHARES,
  tokenHash,
  nowMs,
}) {
  const shares = Number(quotaShares);
  const safeShares = Number.isFinite(shares) && shares >= 0.5 && shares <= 1000 ? shares : DEFAULT_SHARES;
  return (
    `INSERT INTO members (member_id, display_name, avatar_color, quota_shares, ingest_token_hash, active, created_at, updated_at) ` +
    `VALUES ('${sqlEscape(memberId)}', '${sqlEscape(displayName)}', '${sqlEscape(avatarColor)}', ` +
    `${safeShares}, '${sqlEscape(tokenHash)}', 1, ${nowMs}, ${nowMs});`
  );
}

export function buildRotateTokenSql({ memberId, tokenHash, nowMs }) {
  return (
    `UPDATE members SET ingest_token_hash = '${sqlEscape(tokenHash)}', updated_at = ${nowMs} ` +
    `WHERE member_id = '${sqlEscape(memberId)}';`
  );
}

export function buildSetActiveSql({ memberId, active, nowMs }) {
  const activeInt = active ? 1 : 0;
  return (
    `UPDATE members SET active = ${activeInt}, updated_at = ${nowMs} ` +
    `WHERE member_id = '${sqlEscape(memberId)}';`
  );
}

function parseArgs(argv) {
  const command = argv[0] || 'help';
  const flags = {};
  const emails = [];
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eqIdx = arg.indexOf('=');
    let key;
    let val;
    if (eqIdx !== -1) {
      key = arg.slice(2, eqIdx);
      val = arg.slice(eqIdx + 1);
    } else {
      key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        val = next;
        i += 1;
      } else {
        val = true;
      }
    }
    if (key === 'email') {
      String(val)
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
        .forEach((e) => emails.push(e));
    } else {
      flags[key] = val;
    }
  }
  flags.emails = emails;
  return { command, flags };
}

function runWranglerSql(dbName, sql, isRemote) {
  const targetFlag = isRemote ? '--remote' : '--local';
  const wranglerJs = path.join(workerRoot, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  const args = ['d1', 'execute', dbName, targetFlag, ...(isRemote ? ['--yes'] : []), '--command', sql];

  if (fs.existsSync(wranglerJs)) {
    return execFileSync(process.execPath, [wranglerJs, ...args], {
      cwd: workerRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  // Fallback if local node_modules/wrangler is absent
  if (process.platform === 'win32') {
    const escapedSql = sql.replace(/"/g, '\\"');
    const cmdLine = `npx wrangler d1 execute ${dbName} ${targetFlag} --command "${escapedSql}"`;
    return execFileSync(cmdLine, [], {
      cwd: workerRoot,
      encoding: 'utf8',
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  return execFileSync('npx', ['wrangler', ...args], {
    cwd: workerRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function printHelp() {
  console.log(`
Antigravity Family Quota Monitor — Member & Token Manager

Commands:
  create      Create a new family member, generate Bearer token, SQL, and collector config.json
  list        List existing family members from D1 (--local or --remote)
  rotate      Rotate a member's ingest Bearer token and regenerate collector config.json
  deactivate  Disable a member's ingest token (active = 0)
  activate    Re-enable a deactivated member (active = 1)
  viewer-token Generate a cryptographically random FAMILY_VIEWER_TOKEN (read-only dashboard)
  admin-token  Generate a cryptographically random FAMILY_ADMIN_TOKEN (admin panel & resets)

Options:
  --id <member_id>         Member ID (lowercase a-z, 0-9, _, -, 2-32 chars)
  --name <display_name>    Display name (e.g. "哈基米")
  --color <#rrggbb>        Avatar hex color (default: ${DEFAULT_COLOR})
  --shares <number>        Quota allocation shares in [0.5, 1000] (default: ${DEFAULT_SHARES})
  --email <addr[,addr2]>   Family Google email(s) to pre-fill in config.json (never sent to server!)
  --device-label <label>   Default deviceLabel in generated config.json
  --endpoint <url>         Backend URL (default: ${DEFAULT_ENDPOINT})
  --db <name>              D1 database name (default: ${DEFAULT_DB_NAME})
  --out <file>             Write generated collector config.json to this path
  --local                  Target local wrangler D1 (default)
  --remote                 Target remote production Cloudflare D1
  --apply                  Execute the generated SQL immediately via wrangler d1 execute
`);
}

function printUsageBundle({
  memberId,
  displayName,
  quotaShares,
  token,
  tokenHash,
  sql,
  dbName,
  isRemote,
  configObj,
  outPath,
}) {
  const targetFlag = isRemote ? '--remote' : '--local';
  const configJson = JSON.stringify(configObj, null, 2);

  if (outPath) {
    const resolved = path.resolve(outPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, `${configJson}\n`, { encoding: 'utf8', mode: 0o600 });
    console.log(`[ok] Wrote collector config to: ${resolved}`);
  }

  console.log('\n============================================================');
  console.log(`Member ID    : ${memberId}`);
  if (displayName) console.log(`Display Name : ${displayName}`);
  if (quotaShares !== undefined && quotaShares !== null) {
    console.log(`Quota Shares : ${quotaShares}x`);
  }
  console.log(`Bearer Token : ${token}`);
  console.log(`SHA-256 Hash : ${tokenHash}`);
  console.log('============================================================');
  console.log('\n[!] SAVE THE BEARER TOKEN ABOVE NOW. Only its SHA-256 hash is stored in D1.\n');

  console.log('--- SQL Statement ---');
  console.log(sql);
  console.log('\n--- Run with Wrangler ---');
  console.log(`npx wrangler d1 execute ${dbName} ${targetFlag} --command "${sql.replace(/"/g, '\\"')}"`);

  console.log('\n--- Collector config.json (give to this family member) ---');
  console.log(configJson);

  console.log('\n--- Google Colab Secrets (if using Colab ephemeral mode) ---');
  console.log(`AGY_FAMILY_ENDPOINT=${configObj.endpoint}`);
  console.log(`AGY_FAMILY_TOKEN=${token}`);
  console.log(`AGY_FAMILY_ACCOUNTS=${configObj.allowedAccounts.join(',')}`);
  console.log('AGY_FAMILY_DEVICE_MODE=ephemeral');
  console.log('');
}

function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  const dbName = typeof flags.db === 'string' ? flags.db : DEFAULT_DB_NAME;
  const isRemote = Boolean(flags.remote);
  const endpoint = typeof flags.endpoint === 'string' ? flags.endpoint : DEFAULT_ENDPOINT;
  const nowMs = Date.now();

  if (command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return;
  }

  if (command === 'viewer-token') {
    const viewerToken = generateToken('agy_view');
    console.log('\nGenerated FAMILY_VIEWER_TOKEN:');
    console.log(`  ${viewerToken}\n`);
    console.log('Set in Cloudflare Worker secrets:');
    console.log('  npx wrangler secret put FAMILY_VIEWER_TOKEN');
    console.log(`\nQuick unlock URL (viewer):\n  ${endpoint}/?token=${viewerToken}\n`);
    return;
  }

  if (command === 'admin-token') {
    const adminToken = generateToken('agy_adm');
    console.log('\nGenerated FAMILY_ADMIN_TOKEN:');
    console.log(`  ${adminToken}\n`);
    console.log('Set in Cloudflare Worker secrets:');
    console.log('  npx wrangler secret put FAMILY_ADMIN_TOKEN');
    console.log(`\nQuick unlock URL (admin):\n  ${endpoint}/?token=${adminToken}\n`);
    return;
  }

  if (command === 'list') {
    const sql =
      'SELECT member_id, display_name, avatar_color, quota_shares, active, created_at, updated_at FROM members ORDER BY created_at ASC;';
    if (flags['sql-only']) {
      console.log(sql);
      return;
    }
    try {
      const out = runWranglerSql(dbName, sql, isRemote);
      console.log(out);
    } catch (err) {
      console.error('Failed to query D1 via wrangler:', err.stderr || err.message);
      console.log('\nYou can run this SQL manually:\n' + sql);
      process.exitCode = 1;
    }
    return;
  }

  if (command === 'create') {
    const memberId = typeof flags.id === 'string' ? flags.id.trim() : '';
    const displayName = typeof flags.name === 'string' ? flags.name.trim() : '';
    const avatarColor = typeof flags.color === 'string' ? flags.color.trim() : DEFAULT_COLOR;
    const quotaShares =
      flags.shares !== undefined ? Number(flags.shares) : DEFAULT_SHARES;

    if (!MEMBER_ID_RE.test(memberId)) {
      console.error('Error: --id is required and must match ^[a-z0-9_-]{2,32}$');
      process.exitCode = 1;
      return;
    }
    if (!displayName) {
      console.error('Error: --name is required');
      process.exitCode = 1;
      return;
    }
    if (!HEX_COLOR_RE.test(avatarColor)) {
      console.error('Error: --color must be a 6-digit hex color like #3b82f6');
      process.exitCode = 1;
      return;
    }
    if (!Number.isFinite(quotaShares) || quotaShares < 0.5 || quotaShares > 1000) {
      console.error('Error: --shares must be a finite number between 0.5 and 1000');
      process.exitCode = 1;
      return;
    }

    const token = generateToken('agy_mem');
    const tokenHash = sha256Hex(token);
    const sql = buildCreateMemberSql({
      memberId,
      displayName,
      avatarColor,
      quotaShares,
      tokenHash,
      nowMs,
    });
    const configObj = buildMemberConfig({
      memberId,
      displayName,
      token,
      endpoint,
      emails: flags.emails,
      deviceLabel: typeof flags['device-label'] === 'string' ? flags['device-label'] : '',
    });

    if (flags.apply) {
      try {
        const out = runWranglerSql(dbName, sql, isRemote);
        console.log(out);
      } catch (err) {
        console.error('Error applying SQL to D1:', err.stderr || err.message);
        process.exitCode = 1;
        return;
      }
    }

    printUsageBundle({
      memberId,
      displayName,
      quotaShares,
      token,
      tokenHash,
      sql,
      dbName,
      isRemote,
      configObj,
      outPath: typeof flags.out === 'string' ? flags.out : null,
    });
    return;
  }

  if (command === 'rotate') {
    const memberId = typeof flags.id === 'string' ? flags.id.trim() : '';
    if (!MEMBER_ID_RE.test(memberId)) {
      console.error('Error: --id is required and must match ^[a-z0-9_-]{2,32}$');
      process.exitCode = 1;
      return;
    }

    const token = generateToken('agy_mem');
    const tokenHash = sha256Hex(token);
    const sql = buildRotateTokenSql({ memberId, tokenHash, nowMs });
    const configObj = buildMemberConfig({
      memberId,
      displayName: typeof flags.name === 'string' ? flags.name.trim() : memberId,
      token,
      endpoint,
      emails: flags.emails,
      deviceLabel: typeof flags['device-label'] === 'string' ? flags['device-label'] : '',
    });

    if (flags.apply) {
      try {
        const out = runWranglerSql(dbName, sql, isRemote);
        console.log(out);
      } catch (err) {
        console.error('Error applying SQL to D1:', err.stderr || err.message);
        process.exitCode = 1;
        return;
      }
    }

    printUsageBundle({
      memberId,
      displayName: typeof flags.name === 'string' ? flags.name.trim() : null,
      token,
      tokenHash,
      sql,
      dbName,
      isRemote,
      configObj,
      outPath: typeof flags.out === 'string' ? flags.out : null,
    });
    return;
  }

  if (command === 'deactivate' || command === 'activate') {
    const memberId = typeof flags.id === 'string' ? flags.id.trim() : '';
    if (!MEMBER_ID_RE.test(memberId)) {
      console.error('Error: --id is required and must match ^[a-z0-9_-]{2,32}$');
      process.exitCode = 1;
      return;
    }
    const active = command === 'activate';
    const sql = buildSetActiveSql({ memberId, active, nowMs });

    if (flags.apply) {
      try {
        const out = runWranglerSql(dbName, sql, isRemote);
        console.log(out);
      } catch (err) {
        console.error('Error applying SQL to D1:', err.stderr || err.message);
        process.exitCode = 1;
        return;
      }
    } else {
      const targetFlag = isRemote ? '--remote' : '--local';
      console.log('\n--- SQL Statement ---');
      console.log(sql);
      console.log('\n--- Run with Wrangler ---');
      console.log(`npx wrangler d1 execute ${dbName} ${targetFlag} --command "${sql.replace(/"/g, '\\"')}"\n`);
    }
    return;
  }

  console.error(`Unknown command: ${command}`);
  printHelp();
  process.exitCode = 1;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
