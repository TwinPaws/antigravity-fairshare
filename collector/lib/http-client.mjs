import { execFileSync } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { COLLECTOR_VERSION } from './config.mjs';

export const DEFAULT_TIMEOUT_MS = 15000;
export const DEFAULT_MAX_RETRIES = 3;

export class HttpRequestError extends Error {
  constructor(message, { status = 0, code = 'NETWORK_ERROR', body = null, retryable = false } = {}) {
    super(message);
    this.name = 'HttpRequestError';
    this.status = status;
    this.code = code;
    this.body = body;
    this.retryable = retryable;
  }
}

function normalizeProxyUrlString(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    return trimmed;
  }
  return `http://${trimmed}`;
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

export function matchesNoProxy(hostname, noProxyList) {
  if (!noProxyList || !hostname) return false;
  const host = String(hostname).toLowerCase().replace(/^\[|\]$/g, '');
  const entries = String(noProxyList)
    .split(/[,;\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  for (const rawEntry of entries) {
    if (rawEntry === '*') return true;
    if (rawEntry === '<local>' && !host.includes('.')) return true;
    // Strip optional port
    const entry = rawEntry.replace(/:\d+$/, '');
    if (!entry) continue;
    if (entry.includes('*')) {
      const escaped = entry.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      if (new RegExp(`^${escaped}$`, 'i').test(host)) return true;
      continue;
    }
    const clean = entry.startsWith('.') ? entry.slice(1) : entry;
    if (host === clean || host.endsWith(`.${clean}`)) return true;
  }
  return false;
}

export function parseWindowsRegProxy(regOutput, targetProtocol = 'https:') {
  if (!regOutput) return null;
  const enableMatch = regOutput.match(/ProxyEnable\s+REG_DWORD\s+(0x[0-9a-fA-F]+|\d+)/i);
  if (!enableMatch) return null;
  const enabled = Number(enableMatch[1]) !== 0;
  if (!enabled) return null;

  const serverMatch = regOutput.match(/ProxyServer\s+REG_SZ\s+(.+)/i);
  if (!serverMatch) return null;
  const rawServer = serverMatch[1].trim();
  if (!rawServer) return null;

  const overrideMatch = regOutput.match(/ProxyOverride\s+REG_SZ\s+(.+)/i);
  const bypass = overrideMatch ? overrideMatch[1].trim() : '';

  let chosen = null;
  if (rawServer.includes('=')) {
    const map = {};
    for (const part of rawServer.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) {
        const k = part.slice(0, idx).trim().toLowerCase();
        const v = part.slice(idx + 1).trim();
        if (v) map[k] = v;
      }
    }
    chosen =
      targetProtocol === 'https:'
        ? map.https || map.http || null
        : map.http || map.https || null;
  } else {
    chosen = rawServer;
  }

  const url = normalizeProxyUrlString(chosen);
  return url ? { url, bypass, source: 'windows-wininet' } : null;
}

export function parseMacScutilProxy(scutilOutput, targetProtocol = 'https:') {
  if (!scutilOutput) return null;
  const getVal = (key) => {
    const m = scutilOutput.match(new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, 'm'));
    return m ? m[1].trim() : null;
  };

  const httpsEnabled = getVal('HTTPSEnable') === '1';
  const httpEnabled = getVal('HTTPEnable') === '1';

  let host = null;
  let port = null;
  if (targetProtocol === 'https:' && httpsEnabled) {
    host = getVal('HTTPSProxy');
    port = getVal('HTTPSPort');
  } else if (httpEnabled) {
    host = getVal('HTTPProxy');
    port = getVal('HTTPPort');
  } else if (httpsEnabled) {
    host = getVal('HTTPSProxy');
    port = getVal('HTTPSPort');
  }

  if (!host) return null;

  const bypassItems = [];
  const exBlock = scutilOutput.match(/ExceptionsList\s*:\s*<array>\s*\{([\s\S]*?)\}/);
  if (exBlock) {
    for (const line of exBlock[1].split('\n')) {
      const m = line.match(/^\s*\d+\s*:\s*(.+)$/);
      if (m) bypassItems.push(m[1].trim());
    }
  }

  const url = normalizeProxyUrlString(port ? `${host}:${port}` : host);
  return url ? { url, bypass: bypassItems.join(','), source: 'macos-scutil' } : null;
}

export function detectOsSystemProxy({
  targetProtocol = 'https:',
  platform = process.platform,
  execFn = execFileSync,
} = {}) {
  try {
    if (platform === 'win32') {
      const out = execFn(
        'reg',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }
      );
      return parseWindowsRegProxy(out, targetProtocol);
    }
    if (platform === 'darwin') {
      const out = execFn('scutil', ['--proxy'], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return parseMacScutilProxy(out, targetProtocol);
    }
  } catch {
    // OS proxy detection is best-effort
  }
  return null;
}

export function resolveProxyUrl({
  configProxy = null,
  targetUrl,
  env = process.env,
  platform = process.platform,
  execFn = execFileSync,
} = {}) {
  const parsedTarget = new URL(targetUrl);
  const proto = parsedTarget.protocol;
  const hostname = parsedTarget.hostname;

  // 1. Explicit config proxy (highest priority)
  if (configProxy) {
    const normalized = normalizeProxyUrlString(configProxy);
    if (normalized) {
      return { url: normalized, source: 'config' };
    }
  }

  // Never auto-proxy loopback targets unless configProxy was explicitly forced
  if (isLoopbackHost(hostname)) {
    return { url: null, source: 'direct-loopback' };
  }

  // 2. Environment variables (respecting NO_PROXY)
  const noProxy = env.NO_PROXY || env.no_proxy || '';
  if (!matchesNoProxy(hostname, noProxy)) {
    const envRaw =
      proto === 'https:'
        ? env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy
        : env.HTTP_PROXY || env.http_proxy;
    if (envRaw) {
      const normalized = normalizeProxyUrlString(envRaw);
      if (normalized) {
        return { url: normalized, source: 'env' };
      }
    }
  }

  // 3. OS system proxy (Windows WinINET / macOS scutil)
  const osProxy = detectOsSystemProxy({ targetProtocol: proto, platform, execFn });
  if (osProxy && !matchesNoProxy(hostname, osProxy.bypass)) {
    return { url: osProxy.url, source: osProxy.source };
  }

  return { url: null, source: 'direct' };
}

function buildProxyAuthHeader(proxyUrlObj) {
  if (!proxyUrlObj.username && !proxyUrlObj.password) return null;
  const user = decodeURIComponent(proxyUrlObj.username || '');
  const pass = decodeURIComponent(proxyUrlObj.password || '');
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
}

export function openHttpsProxyTunnel({
  proxyUrl,
  targetHost,
  targetPort,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  rejectUnauthorized = true,
}) {
  return new Promise((resolve, reject) => {
    const pUrl = new URL(proxyUrl);
    const proxyPort = Number(pUrl.port) || (pUrl.protocol === 'https:' ? 443 : 80);
    const socket =
      pUrl.protocol === 'https:'
        ? tls.connect({ host: pUrl.hostname, port: proxyPort, servername: pUrl.hostname })
        : net.connect({ host: pUrl.hostname, port: proxyPort });

    let settled = false;
    const finishError = (err) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(err);
    };

    const timer = setTimeout(() => {
      finishError(
        new HttpRequestError(`Proxy CONNECT timeout after ${timeoutMs}ms`, {
          code: 'PROXY_TIMEOUT',
          retryable: true,
        })
      );
    }, timeoutMs);

    socket.once('error', (err) => {
      clearTimeout(timer);
      finishError(
        new HttpRequestError(`Proxy connection failed: ${err.message}`, {
          code: err.code || 'PROXY_ERROR',
          retryable: true,
        })
      );
    });

    const onConnected = () => {
      const authHeader = buildProxyAuthHeader(pUrl);
      const lines = [
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1`,
        `Host: ${targetHost}:${targetPort}`,
        'Proxy-Connection: Keep-Alive',
      ];
      if (authHeader) lines.push(`Proxy-Authorization: ${authHeader}`);
      lines.push('', '');
      socket.write(lines.join('\r\n'));
    };

    if (pUrl.protocol === 'https:') {
      socket.once('secureConnect', onConnected);
    } else {
      socket.once('connect', onConnected);
    }

    let headBuf = Buffer.alloc(0);
    const onData = (chunk) => {
      headBuf = Buffer.concat([headBuf, chunk]);
      const headerEnd = headBuf.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        if (headBuf.length > 16384) {
          clearTimeout(timer);
          finishError(
            new HttpRequestError('Proxy CONNECT response headers too large', {
              code: 'PROXY_PROTOCOL_ERROR',
              retryable: false,
            })
          );
        }
        return;
      }

      socket.off('data', onData);
      clearTimeout(timer);

      const headerText = headBuf.slice(0, headerEnd).toString('latin1');
      const statusLine = headerText.split('\r\n')[0] || '';
      const match = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})/i);
      const statusCode = match ? Number(match[1]) : 0;

      if (statusCode !== 200) {
        finishError(
          new HttpRequestError(`Proxy CONNECT rejected with status ${statusCode || 'unknown'}`, {
            status: statusCode,
            code: 'PROXY_CONNECT_FAILED',
            retryable: statusCode >= 500 || statusCode === 429,
          })
        );
        return;
      }

      const leftover = headBuf.slice(headerEnd + 4);
      if (leftover.length > 0) {
        socket.unshift(leftover);
      }

      const tlsSocket = tls.connect({
        socket,
        servername: targetHost,
        rejectUnauthorized,
      });

      settled = true;
      resolve(tlsSocket);
    };

    socket.on('data', onData);
  });
}

async function performSingleRequest({
  url,
  method = 'GET',
  headers = {},
  bodyStr = null,
  proxyUrl = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  rejectUnauthorized = true,
}) {
  const target = new URL(url);
  const isHttps = target.protocol === 'https:';
  const targetPort = Number(target.port) || (isHttps ? 443 : 80);

  const reqHeaders = {
    Accept: 'application/json',
    'User-Agent': `agy-family-collector/${COLLECTOR_VERSION}`,
    ...headers,
  };
  if (bodyStr !== null) {
    reqHeaders['Content-Length'] = Buffer.byteLength(bodyStr, 'utf8');
  }

  let transport = isHttps ? https : http;
  let reqOptions;

  if (proxyUrl && isHttps) {
    const tlsSocket = await openHttpsProxyTunnel({
      proxyUrl,
      targetHost: target.hostname,
      targetPort,
      timeoutMs,
      rejectUnauthorized,
    });
    reqOptions = {
      protocol: 'https:',
      hostname: target.hostname,
      port: targetPort,
      path: `${target.pathname}${target.search}`,
      method,
      headers: reqHeaders,
      agent: false,
      createConnection: () => tlsSocket,
    };
  } else if (proxyUrl && !isHttps) {
    const pUrl = new URL(proxyUrl);
    transport = pUrl.protocol === 'https:' ? https : http;
    const authHeader = buildProxyAuthHeader(pUrl);
    if (authHeader) {
      reqHeaders['Proxy-Authorization'] = authHeader;
    }
    reqHeaders.Host = target.host;
    reqOptions = {
      hostname: pUrl.hostname,
      port: Number(pUrl.port) || (pUrl.protocol === 'https:' ? 443 : 80),
      path: target.href,
      method,
      headers: reqHeaders,
      agent: false,
    };
  } else {
    reqOptions = {
      protocol: target.protocol,
      hostname: target.hostname,
      port: targetPort,
      path: `${target.pathname}${target.search}`,
      method,
      headers: reqHeaders,
      rejectUnauthorized,
    };
  }

  return new Promise((resolve, reject) => {
    const req = transport.request(reqOptions, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const rawText = Buffer.concat(chunks).toString('utf8');
        const status = res.statusCode || 0;
        let parsedJson = null;
        if (rawText.length > 0) {
          try {
            parsedJson = JSON.parse(rawText);
          } catch {
            if (status >= 200 && status < 300) {
              reject(
                new HttpRequestError(`Expected JSON response from ${target.pathname}, received non-JSON body`, {
                  status,
                  code: 'INVALID_JSON',
                  body: rawText.slice(0, 200),
                  retryable: false,
                })
              );
              return;
            }
          }
        }

        if (status >= 200 && status < 300) {
          if (parsedJson === null || typeof parsedJson !== 'object') {
            reject(
              new HttpRequestError(`Expected JSON object response from ${target.pathname}`, {
                status,
                code: 'INVALID_JSON',
                retryable: false,
              })
            );
            return;
          }
          resolve({ status, headers: res.headers, data: parsedJson });
          return;
        }

        const errCode = parsedJson?.error?.code || `HTTP_${status}`;
        const errMsg =
          parsedJson?.error?.message ||
          `HTTP ${status} from ${target.pathname}`;
        const retryable = status >= 500 || status === 429;
        reject(
          new HttpRequestError(errMsg, {
            status,
            code: errCode,
            body: parsedJson,
            retryable,
          })
        );
      });
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy(
        new HttpRequestError(`Request timeout after ${timeoutMs}ms`, {
          code: 'TIMEOUT',
          retryable: true,
        })
      );
    });

    req.on('error', (err) => {
      if (err instanceof HttpRequestError) {
        reject(err);
        return;
      }
      reject(
        new HttpRequestError(`Network error: ${err.message}`, {
          code: err.code || 'NETWORK_ERROR',
          retryable: true,
        })
      );
    });

    if (bodyStr !== null) {
      req.write(bodyStr);
    }
    req.end();
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createHttpClient({
  proxy = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxRetries = DEFAULT_MAX_RETRIES,
  baseRetryDelayMs = 400,
  rejectUnauthorized = true,
  env = process.env,
  platform = process.platform,
} = {}) {
  return {
    resolveProxy(targetUrl) {
      return resolveProxyUrl({ configProxy: proxy, targetUrl, env, platform });
    },
    async requestJson({ url, method = 'GET', headers = {}, body = undefined }) {
      const resolvedProxy = resolveProxyUrl({ configProxy: proxy, targetUrl: url, env, platform });
      const bodyStr = body !== undefined ? JSON.stringify(body) : null;
      const finalHeaders = { ...headers };
      if (bodyStr !== null && !finalHeaders['Content-Type']) {
        finalHeaders['Content-Type'] = 'application/json';
      }

      let lastErr = null;
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        try {
          return await performSingleRequest({
            url,
            method,
            headers: finalHeaders,
            bodyStr,
            proxyUrl: resolvedProxy.url,
            timeoutMs,
            rejectUnauthorized,
          });
        } catch (err) {
          lastErr = err;
          if (!err?.retryable || attempt >= maxRetries) {
            throw err;
          }
          const delay = baseRetryDelayMs * Math.pow(2, attempt) + Math.floor(Math.random() * 150);
          await sleep(delay);
        }
      }
      throw lastErr;
    },
  };
}
