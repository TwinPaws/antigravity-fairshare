import { chunkPayloadHourly, MAX_HOURLY_PER_REQUEST } from '../aggregator.mjs';
import { createHttpClient, HttpRequestError } from '../http-client.mjs';

export function createCloudflareWorkerSink({
  endpoint,
  token,
  proxy = null,
  timeoutMs = 15000,
  maxRetries = 3,
  httpClient = null,
}) {
  const baseUrl = String(endpoint || '').replace(/\/+$/, '');
  const client = httpClient || createHttpClient({ proxy, timeoutMs, maxRetries });

  return {
    name: 'cloudflare-worker',
    endpoint: baseUrl,
    resolveProxy(pathSuffix = '/api/v1/health') {
      return client.resolveProxy(`${baseUrl}${pathSuffix}`);
    },
    async health() {
      const res = await client.requestJson({
        url: `${baseUrl}/api/v1/health`,
        method: 'GET',
      });
      if (res.data?.ok !== true) {
        throw new HttpRequestError('Health check returned ok !== true', {
          status: res.status,
          code: 'HEALTH_INVALID',
          body: res.data,
        });
      }
      return res.data;
    },
    async send(payload) {
      if (!token) {
        throw new Error('Missing member ingest token (set config.token or AGY_FAMILY_TOKEN)');
      }

      const batches = chunkPayloadHourly(payload, MAX_HOURLY_PER_REQUEST);
      const aggregated = {
        ok: true,
        batches_sent: batches.length,
        member_id: null,
        device_id: payload.device.device_id,
        hours_upserted: 0,
        models_upserted: 0,
        pools_updated: [],
        cycles_opened: [],
        server_time_ms: null,
      };
      const poolsSet = new Set();

      for (const batch of batches) {
        const res = await client.requestJson({
          url: `${baseUrl}/api/v1/ingest`,
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: batch,
        });

        const data = res.data;
        if (!data || data.ok !== true) {
          throw new HttpRequestError('Ingest endpoint returned ok !== true', {
            status: res.status,
            code: data?.error?.code || 'INGEST_FAILED',
            body: data,
          });
        }

        aggregated.member_id = data.member_id || aggregated.member_id;
        aggregated.hours_upserted += Number(data.hours_upserted) || 0;
        aggregated.models_upserted += Number(data.models_upserted) || 0;
        for (const p of data.pools_updated || []) poolsSet.add(p);
        if (Array.isArray(data.cycles_opened)) {
          aggregated.cycles_opened.push(...data.cycles_opened);
        }
        aggregated.server_time_ms = data.server_time_ms || aggregated.server_time_ms;
      }

      aggregated.pools_updated = Array.from(poolsSet);
      return aggregated;
    },
  };
}
