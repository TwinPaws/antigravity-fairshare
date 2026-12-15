import {
  handleAdminCreateMember,
  handleAdminOverview,
  handleAdminPatchMember,
  handleAdminRotateToken,
  handleAdminUpdateModelWeights,
  handleAdminUpdatePoolCapacities,
  handleAdminUpdateSettings,
  handleAdminUpdateShares,
} from './admin.js';
import {
  handleAuthLogin,
  handleAuthLogout,
  handleAuthMe,
  requireAdmin,
  requireViewerAuth,
} from './auth.js';
import { handleManualCycleReset, handleManualCycleUndo } from './cycles.js';
import { handleDashboardSummary } from './dashboard.js';
import { handleIngest } from './ingest.js';
import {
  SCHEMA_VERSION,
  SECURITY_HEADERS,
  SERVICE_NAME,
  SERVICE_VERSION,
  errorResponse,
  jsonResponse,
  loadAppSettings,
} from './utils.js';

const ADMIN_MEMBER_PATCH_RE = /^\/api\/v1\/admin\/members\/([a-z0-9_-]{2,32})$/;
const ADMIN_MEMBER_ROTATE_RE = /^\/api\/v1\/admin\/members\/([a-z0-9_-]{2,32})\/rotate-token$/;

function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(k)) headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function handleHealth(env, nowMs) {
  const settings = await loadAppSettings(env);
  return jsonResponse({
    ok: true,
    service: SERVICE_NAME,
    schema_version: SCHEMA_VERSION,
    version: SERVICE_VERSION,
    latest_collector_version: settings.latest_collector_version,
    release_download_url: settings.release_download_url,
    release_sha256: settings.release_sha256,
    timezone: settings.timezone,
    pool_mode: settings.pool_mode,
    tracking_start_ms: settings.tracking_start_ms,
    server_time_ms: nowMs,
  });
}

export async function handleRequest(request, env, ctx = null, options = {}) {
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  // Route /api/* exclusively through the Worker API
  if (path === '/api' || path.startsWith('/api/')) {
    try {
      // Public health check
      if (path === '/api/v1/health') {
        if (method !== 'GET' && method !== 'HEAD') {
          return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Only GET is allowed for /api/v1/health');
        }
        return await handleHealth(env, nowMs);
      }

      // Member ingest (Bearer token authenticated)
      if (path === '/api/v1/ingest') {
        if (method !== 'POST') {
          return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Only POST is allowed for /api/v1/ingest');
        }
        return await handleIngest(request, env, ctx, nowMs);
      }

      // Dashboard authentication endpoints
      if (path === '/api/v1/auth/login') {
        if (method !== 'POST') {
          return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Only POST is allowed for /api/v1/auth/login');
        }
        return await handleAuthLogin(request, env, nowMs);
      }

      if (path === '/api/v1/auth/logout') {
        if (method !== 'POST') {
          return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Only POST is allowed for /api/v1/auth/logout');
        }
        return await handleAuthLogout(request);
      }

      if (path === '/api/v1/auth/me') {
        if (method !== 'GET') {
          return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Only GET is allowed for /api/v1/auth/me');
        }
        return await handleAuthMe(request, env, nowMs);
      }

      // Viewer or Admin authenticated dashboard endpoint
      if (path === '/api/v1/dashboard/summary') {
        if (method !== 'GET') {
          return errorResponse(
            405,
            'METHOD_NOT_ALLOWED',
            'Only GET is allowed for /api/v1/dashboard/summary',
          );
        }
        const viewer = await requireViewerAuth(request, env, nowMs);
        if (!viewer.ok) return viewer.response;
        return await handleDashboardSummary(request, env, nowMs, viewer.auth);
      }

      // Admin-only manual cycle management endpoints
      if (path === '/api/v1/cycles/reset') {
        if (method !== 'POST') {
          return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Only POST is allowed for /api/v1/cycles/reset');
        }
        const admin = await requireAdmin(request, env, nowMs);
        if (!admin.ok) return admin.response;
        return await handleManualCycleReset(request, env, nowMs);
      }

      if (path === '/api/v1/cycles/undo') {
        if (method !== 'POST') {
          return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Only POST is allowed for /api/v1/cycles/undo');
        }
        const admin = await requireAdmin(request, env, nowMs);
        if (!admin.ok) return admin.response;
        return await handleManualCycleUndo(request, env, nowMs);
      }

      // Admin-only management endpoints (/api/v1/admin/*)
      if (path === '/api/v1/admin/overview') {
        if (method !== 'GET') {
          return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Only GET is allowed for /api/v1/admin/overview');
        }
        const admin = await requireAdmin(request, env, nowMs);
        if (!admin.ok) return admin.response;
        return await handleAdminOverview(request, env, nowMs);
      }

      if (path === '/api/v1/admin/members/shares') {
        if (method !== 'PUT') {
          return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Only PUT is allowed for /api/v1/admin/members/shares');
        }
        const admin = await requireAdmin(request, env, nowMs);
        if (!admin.ok) return admin.response;
        return await handleAdminUpdateShares(request, env, nowMs);
      }

      if (path === '/api/v1/admin/members') {
        if (method !== 'POST') {
          return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Only POST is allowed for /api/v1/admin/members');
        }
        const admin = await requireAdmin(request, env, nowMs);
        if (!admin.ok) return admin.response;
        return await handleAdminCreateMember(request, env, nowMs);
      }

      const rotateMatch = ADMIN_MEMBER_ROTATE_RE.exec(path);
      if (rotateMatch) {
        if (method !== 'POST') {
          return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Only POST is allowed for rotate-token');
        }
        const admin = await requireAdmin(request, env, nowMs);
        if (!admin.ok) return admin.response;
        return await handleAdminRotateToken(request, env, rotateMatch[1], nowMs);
      }

      const patchMatch = ADMIN_MEMBER_PATCH_RE.exec(path);
      if (patchMatch) {
        if (method !== 'PATCH') {
          return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Only PATCH is allowed for /api/v1/admin/members/:id');
        }
        const admin = await requireAdmin(request, env, nowMs);
        if (!admin.ok) return admin.response;
        return await handleAdminPatchMember(request, env, patchMatch[1], nowMs);
      }

      if (path === '/api/v1/admin/pool-capacities') {
        if (method !== 'PUT') {
          return errorResponse(
            405,
            'METHOD_NOT_ALLOWED',
            'Only PUT is allowed for /api/v1/admin/pool-capacities',
          );
        }
        const admin = await requireAdmin(request, env, nowMs);
        if (!admin.ok) return admin.response;
        return await handleAdminUpdatePoolCapacities(request, env, nowMs);
      }

      if (path === '/api/v1/admin/model-weights') {
        if (method !== 'PUT') {
          return errorResponse(
            405,
            'METHOD_NOT_ALLOWED',
            'Only PUT is allowed for /api/v1/admin/model-weights',
          );
        }
        const admin = await requireAdmin(request, env, nowMs);
        if (!admin.ok) return admin.response;
        return await handleAdminUpdateModelWeights(request, env, nowMs);
      }

      if (path === '/api/v1/admin/settings') {
        if (method !== 'PUT') {
          return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Only PUT is allowed for /api/v1/admin/settings');
        }
        const admin = await requireAdmin(request, env, nowMs);
        if (!admin.ok) return admin.response;
        return await handleAdminUpdateSettings(request, env, nowMs);
      }

      return errorResponse(404, 'NOT_FOUND', `Unknown API route: ${method} ${path}`);
    } catch (err) {
      console.error('[agy-family-quota] Unhandled API error:', err);
      return errorResponse(500, 'INTERNAL_ERROR', 'Internal server error');
    }
  }

  // Non-API paths fall through to static SPA assets
  if (env?.ASSETS && typeof env.ASSETS.fetch === 'function') {
    const assetResponse = await env.ASSETS.fetch(request);
    return withSecurityHeaders(assetResponse);
  }

  return errorResponse(404, 'NOT_FOUND', 'Static assets binding is not configured');
}

export default {
  async fetch(request, env, ctx) {
    return handleRequest(request, env, ctx);
  },
};
