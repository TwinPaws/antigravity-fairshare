import {
  AUTH_COOKIE_NAME,
  SESSION_TTL_SEC,
  errorResponse,
  jsonResponse,
  loadAppSettings,
  readJsonBody,
} from './utils.js';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export async function sha256Bytes(input) {
  const data = typeof input === 'string' ? textEncoder.encode(input) : input;
  const digest = await crypto.subtle.digest('SHA-256', data);
  return new Uint8Array(digest);
}

export async function sha256Hex(input) {
  const bytes = await sha256Bytes(input);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function bytesToBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToString(b64url) {
  const padded = b64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64url.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return textDecoder.decode(bytes);
}

/**
 * Constant-time string equality using fixed-length SHA-256 digests so neither
 * content nor length leaks through timing.
 */
export async function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length === 0 || b.length === 0) return false;
  const [hashA, hashB] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  let diff = a.length ^ b.length;
  for (let i = 0; i < hashA.length; i += 1) {
    diff |= hashA[i] ^ hashB[i];
  }
  return diff === 0;
}

export function isAdminConfigured(env) {
  return typeof env?.FAMILY_ADMIN_TOKEN === 'string' && env.FAMILY_ADMIN_TOKEN.length > 0;
}

export function isViewerConfigured(env) {
  return typeof env?.FAMILY_VIEWER_TOKEN === 'string' && env.FAMILY_VIEWER_TOKEN.length > 0;
}

export function extractBearerToken(request) {
  const authHeader = request.headers.get('Authorization') || request.headers.get('authorization');
  if (!authHeader) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return null;
  const token = match[1].trim();
  return token.length > 0 ? token : null;
}

export function parseCookies(request) {
  const header = request.headers.get('Cookie') || request.headers.get('cookie');
  const map = new Map();
  if (!header) return map;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (name) map.set(name, val);
  }
  return map;
}

export function isHttpsRequest(request) {
  try {
    const url = new URL(request.url);
    if (url.protocol === 'https:') return true;
  } catch {
    // ignore malformed URL
  }
  const forwardedProto = request.headers.get('x-forwarded-proto');
  return typeof forwardedProto === 'string' && forwardedProto.toLowerCase() === 'https';
}

async function getSessionSigningKey(env, role = 'viewer') {
  let rawSecret;
  if (role === 'admin') {
    if (!isAdminConfigured(env)) return null;
    const sessionSecret =
      env?.SESSION_SIGNING_SECRET && String(env.SESSION_SIGNING_SECRET).length > 0
        ? String(env.SESSION_SIGNING_SECRET)
        : '';
    rawSecret = await sha256Hex(`session-admin:${env.FAMILY_ADMIN_TOKEN}:${sessionSecret}`);
  } else {
    const fallbackToken = isViewerConfigured(env) ? env.FAMILY_VIEWER_TOKEN : env?.FAMILY_ADMIN_TOKEN || '';
    rawSecret =
      env?.SESSION_SIGNING_SECRET && String(env.SESSION_SIGNING_SECRET).length > 0
        ? String(env.SESSION_SIGNING_SECRET)
        : await sha256Hex(`session:${fallbackToken}`);
  }

  return crypto.subtle.importKey(
    'raw',
    textEncoder.encode(rawSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
}

async function signPayloadString(env, payloadStr, role = 'viewer') {
  const key = await getSessionSigningKey(env, role);
  if (!key) return null;
  const sigBuf = await crypto.subtle.sign('HMAC', key, textEncoder.encode(payloadStr));
  return bytesToBase64Url(new Uint8Array(sigBuf));
}

/**
 * Legacy v1 cookie signer (`<exp_epoch_sec>.<sig>`), kept for testing v1 backward compatibility.
 */
export async function signLegacyV1SessionValue(env, expEpochSec) {
  const payload = String(expEpochSec);
  const sigB64 = await signPayloadString(env, payload, 'viewer');
  return `${payload}.${sigB64}`;
}

/**
 * Signs v2 `agy_family_session` cookie containing `{ v: 2, role, iat, exp }`.
 */
export async function signSessionValue(env, expEpochSec, role = 'viewer', nowMs = Date.now()) {
  const normalizedRole = role === 'admin' ? 'admin' : 'viewer';
  const iatSec = Math.floor(nowMs / 1000);
  const payloadObj = {
    v: 2,
    role: normalizedRole,
    iat: iatSec,
    exp: expEpochSec,
  };
  const payloadB64 = bytesToBase64Url(textEncoder.encode(JSON.stringify(payloadObj)));
  const sigB64 = await signPayloadString(env, payloadB64, normalizedRole);
  if (!sigB64) {
    throw new Error('Cannot sign session cookie for unconfigured role');
  }
  return `${payloadB64}.${sigB64}`;
}

/**
 * Verifies both v2 (`<base64url({v:2,role,iat,exp})>.<sig>`) and legacy v1 (`<exp>.<sig>`, role='viewer') cookies.
 */
export async function verifySessionValue(env, cookieValue, nowMs = Date.now()) {
  if (typeof cookieValue !== 'string' || !cookieValue.includes('.')) {
    return { valid: false };
  }
  const parts = cookieValue.split('.');
  if (parts.length !== 2) return { valid: false };
  const [payloadPart, providedSig] = parts;

  if (!/^[A-Za-z0-9_-]{16,128}$/.test(providedSig)) {
    return { valid: false };
  }

  // Legacy v1 cookie: `<exp_epoch_sec>.<sig>` -> always verified as role = 'viewer'
  if (/^\d{9,12}$/.test(payloadPart)) {
    const expSec = Number(payloadPart);
    if (!Number.isSafeInteger(expSec) || expSec * 1000 <= nowMs) {
      return { valid: false };
    }
    const expectedSig = await signPayloadString(env, payloadPart, 'viewer');
    if (!expectedSig) return { valid: false };
    const match = await constantTimeEqual(providedSig, expectedSig);
    if (!match) return { valid: false };
    return {
      valid: true,
      version: 1,
      role: 'viewer',
      expiresAtMs: expSec * 1000,
    };
  }

  // v2 cookie: `<base64url(JSON)>.<sig>`
  if (!/^[A-Za-z0-9_-]{8,512}$/.test(payloadPart)) {
    return { valid: false };
  }

  let payload;
  try {
    payload = JSON.parse(base64UrlToString(payloadPart));
  } catch {
    return { valid: false };
  }

  if (
    !payload ||
    typeof payload !== 'object' ||
    payload.v !== 2 ||
    (payload.role !== 'admin' && payload.role !== 'viewer') ||
    !Number.isSafeInteger(payload.exp) ||
    !Number.isSafeInteger(payload.iat) ||
    payload.exp * 1000 <= nowMs
  ) {
    return { valid: false };
  }

  // Reject admin cookies if FAMILY_ADMIN_TOKEN is no longer configured
  if (payload.role === 'admin' && !isAdminConfigured(env)) {
    return { valid: false };
  }

  const expectedSig = await signPayloadString(env, payloadPart, payload.role);
  if (!expectedSig) return { valid: false };
  const match = await constantTimeEqual(providedSig, expectedSig);
  if (!match) return { valid: false };

  return {
    valid: true,
    version: 2,
    role: payload.role,
    iatMs: payload.iat * 1000,
    expiresAtMs: payload.exp * 1000,
  };
}

function buildSetCookieHeader(value, maxAgeSec, secure) {
  const parts = [
    `${AUTH_COOKIE_NAME}=${value}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${maxAgeSec}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

/**
 * Matches a plaintext token against FAMILY_ADMIN_TOKEN first (role: "admin"),
 * then FAMILY_VIEWER_TOKEN (role: "viewer"), using constant-time equality.
 */
async function matchFamilyToken(provided, env) {
  if (typeof provided !== 'string' || provided.length === 0) return null;
  if (isAdminConfigured(env) && (await constantTimeEqual(provided, env.FAMILY_ADMIN_TOKEN))) {
    return 'admin';
  }
  if (isViewerConfigured(env) && (await constantTimeEqual(provided, env.FAMILY_VIEWER_TOKEN))) {
    return 'viewer';
  }
  return null;
}

/**
 * Authenticates collector ingest requests via SHA-256 hashed per-member Bearer token.
 * Always derives member_id from the members table row.
 */
export async function authenticateMember(request, env) {
  const token = extractBearerToken(request);
  if (!token) {
    return {
      ok: false,
      response: errorResponse(401, 'UNAUTHORIZED', 'Missing or malformed Bearer token'),
    };
  }
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    'SELECT member_id, display_name, avatar_color, active FROM members WHERE ingest_token_hash = ?',
  )
    .bind(tokenHash)
    .first();

  if (!row || Number(row.active) !== 1) {
    return {
      ok: false,
      response: errorResponse(401, 'UNAUTHORIZED', 'Invalid or inactive member token'),
    };
  }

  return {
    ok: true,
    member: {
      member_id: row.member_id,
      display_name: row.display_name,
      avatar_color: row.avatar_color,
    },
  };
}

/**
 * Verifies dashboard authentication (viewer or admin) via either:
 *   1. Authorization: Bearer <FAMILY_ADMIN_TOKEN | FAMILY_VIEWER_TOKEN>
 *   2. Signed HttpOnly cookie `agy_family_session` (v2 or legacy v1)
 */
export async function verifyViewerRequest(request, env, nowMs = Date.now()) {
  const viewerConfigured = isViewerConfigured(env);
  const adminConfigured = isAdminConfigured(env);

  if (!viewerConfigured && !adminConfigured) {
    return {
      authenticated: false,
      configured: false,
      admin_configured: false,
      role: null,
      auth_mode: null,
    };
  }

  const bearer = extractBearerToken(request);
  if (bearer) {
    const role = await matchFamilyToken(bearer, env);
    if (role) {
      return {
        authenticated: true,
        configured: true,
        admin_configured: adminConfigured,
        role,
        auth_mode: 'bearer',
        method: 'bearer',
      };
    }
  }

  const cookies = parseCookies(request);
  const sessionVal = cookies.get(AUTH_COOKIE_NAME);
  if (sessionVal) {
    const verified = await verifySessionValue(env, sessionVal, nowMs);
    if (verified.valid) {
      return {
        authenticated: true,
        configured: true,
        admin_configured: adminConfigured,
        role: verified.role,
        auth_mode: 'cookie',
        method: 'cookie',
        expiresAtMs: verified.expiresAtMs,
      };
    }
  }

  return {
    authenticated: false,
    configured: true,
    admin_configured: adminConfigured,
    role: null,
    auth_mode: null,
  };
}

export async function requireViewerAuth(request, env, nowMs = Date.now()) {
  const result = await verifyViewerRequest(request, env, nowMs);
  if (!result.configured) {
    return {
      ok: false,
      response: errorResponse(500, 'INTERNAL_ERROR', 'FAMILY_VIEWER_TOKEN secret is not configured'),
    };
  }
  if (!result.authenticated) {
    return {
      ok: false,
      response: errorResponse(401, 'UNAUTHORIZED', 'Viewer authentication required'),
    };
  }
  return { ok: true, auth: result };
}

export async function requireAdmin(request, env, nowMs = Date.now()) {
  const result = await verifyViewerRequest(request, env, nowMs);
  if (!result.configured) {
    return {
      ok: false,
      response: errorResponse(500, 'INTERNAL_ERROR', 'FAMILY_VIEWER_TOKEN secret is not configured'),
    };
  }
  if (!result.authenticated) {
    return {
      ok: false,
      response: errorResponse(401, 'UNAUTHORIZED', 'Viewer authentication required'),
    };
  }
  if (result.role !== 'admin') {
    return {
      ok: false,
      response: errorResponse(403, 'FORBIDDEN', '需要家庭管理员权限'),
    };
  }
  return { ok: true, auth: result };
}

export async function handleAuthLogin(request, env, nowMs = Date.now()) {
  if (!isViewerConfigured(env) && !isAdminConfigured(env)) {
    return errorResponse(500, 'INTERNAL_ERROR', 'FAMILY_VIEWER_TOKEN secret is not configured');
  }

  const parsed = await readJsonBody(request, 16 * 1024);
  if (!parsed.ok) return parsed.response;

  const provided = parsed.data.token;
  const role = await matchFamilyToken(provided, env);
  if (!role) {
    return errorResponse(401, 'UNAUTHORIZED', 'Invalid token');
  }

  const expSec = Math.floor(nowMs / 1000) + SESSION_TTL_SEC;
  const expiresAtMs = expSec * 1000;
  const cookieValue = await signSessionValue(env, expSec, role, nowMs);
  const secure = isHttpsRequest(request);

  return jsonResponse(
    {
      ok: true,
      authenticated: true,
      role,
      expires_at_ms: expiresAtMs,
    },
    200,
    {
      'Set-Cookie': buildSetCookieHeader(cookieValue, SESSION_TTL_SEC, secure),
    },
  );
}

export async function handleAuthLogout(request) {
  const secure = isHttpsRequest(request);
  return jsonResponse(
    {
      ok: true,
      authenticated: false,
    },
    200,
    {
      'Set-Cookie': buildSetCookieHeader('', 0, secure),
    },
  );
}

export async function handleAuthMe(request, env, nowMs = Date.now()) {
  const [viewer, settings] = await Promise.all([
    verifyViewerRequest(request, env, nowMs),
    loadAppSettings(env),
  ]);
  return jsonResponse({
    ok: true,
    authenticated: Boolean(viewer.authenticated),
    role: viewer.authenticated ? viewer.role : null,
    auth_mode: viewer.authenticated ? viewer.auth_mode : null,
    admin_configured: Boolean(viewer.admin_configured),
    timezone: settings.timezone,
    pool_mode: settings.pool_mode,
    server_time_ms: nowMs,
  });
}
