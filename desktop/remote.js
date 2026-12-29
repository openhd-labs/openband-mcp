import { USER_AGENT } from '../shared/updates.js';
import { readFileSync, mkdirSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const DEFAULT_TIMEOUT_MS = 10_000;

export function normalizeBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('Remote URL must be a non-empty http(s) URL.');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid remote URL: ${rawUrl}`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}". Use http:// or https://.`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

export function maskToken(token) {
  if (!token || typeof token !== 'string') return null;
  if (token.length <= 8) return '****';
  return `${token.slice(0, 4)}...${token.slice(-4)}`;
}

export function remoteConfigPath(directory) {
  return join(directory, 'remote.json');
}

export function loadRemoteConfig(directory) {
  try {
    const raw = JSON.parse(readFileSync(remoteConfigPath(directory), 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    const url = typeof raw.url === 'string' && raw.url.trim() ? normalizeBaseUrl(raw.url) : null;
    const token = typeof raw.token === 'string' && raw.token.trim() ? raw.token.trim() : null;
    if (!url && !token) return null;
    return { url, token };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function saveRemoteConfig(directory, { url, token }) {
  const normalizedUrl = normalizeBaseUrl(url);
  const cleanToken = typeof token === 'string' ? token.trim() : '';
  if (!cleanToken) {
    throw new Error('Remote token is required (OPENBAND_READ_TOKEN).');
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const targetPath = remoteConfigPath(directory);
  const temporaryPath = `${targetPath}.${randomUUID()}`;
  writeFileSync(temporaryPath, JSON.stringify({ url: normalizedUrl, token: cleanToken }, null, 2) + '\n', {
    mode: 0o600,
    flag: 'wx'
  });
  renameSync(temporaryPath, targetPath);
  return { url: normalizedUrl, token: cleanToken };
}

export function clearRemoteConfig(directory) {
  try {
    unlinkSync(remoteConfigPath(directory));
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export function resolveRemoteConfig(directory, { url: cliUrl, token: cliToken, env = process.env } = {}) {
  const fileConfig = directory ? loadRemoteConfig(directory) : null;
  const envUrl = env.OPENBAND_URL?.trim() || null;
  const envToken = (env.OPENBAND_TOKEN ?? env.OPENBAND_READ_TOKEN)?.trim() || null;

  const rawUrl = cliUrl?.trim() || envUrl || fileConfig?.url || null;
  const token = cliToken?.trim() || envToken || fileConfig?.token || null;

  if (!rawUrl) return null;

  const urlSource = cliUrl?.trim() ? 'cli_flag' : envUrl ? 'env' : 'config_file';
  const tokenSource = cliToken?.trim() ? 'cli_flag' : envToken ? 'env' : fileConfig?.token ? 'config_file' : null;

  return {
    url: normalizeBaseUrl(rawUrl),
    token,
    urlSource,
    tokenSource
  };
}

function buildQuery(params = {}) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    search.set(key, String(value));
  }
  const encoded = search.toString();
  return encoded ? `?${encoded}` : '';
}

export class RemoteApiError extends Error {
  constructor(message, { status = null, code = null, details = null } = {}) {
    super(message);
    this.name = 'RemoteApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function createRemoteClient({ url, token, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch }) {
  const baseUrl = normalizeBaseUrl(url);

  async function request(path, { method = 'GET', params = {}, body, auth = true } = {}) {
    const fullUrl = `${baseUrl}${path}${buildQuery(params)}`;
    const headers = { 'User-Agent': USER_AGENT, Accept: 'application/json' };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (auth) {
      if (!token) {
        throw new RemoteApiError(
          `Missing OPENBAND_TOKEN for ${baseUrl}${path}. Set OPENBAND_TOKEN, pass --token, or run "openband remote set --url ${baseUrl} --token <READ_TOKEN>".`,
          { status: 401, code: 'MISSING_TOKEN' }
        );
      }
      headers.Authorization = `Bearer ${token}`;
    }

    let response;
    try {
      response = await fetchImpl(fullUrl, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new RemoteApiError(
          `Request to ${fullUrl} timed out after ${timeoutMs}ms.`,
          { code: 'TIMEOUT' }
        );
      }
      const detail = error?.cause?.message || error?.message || String(error);
      throw new RemoteApiError(
        `Failed to connect to OpenBand remote server at ${baseUrl}: ${detail}`,
        { code: 'NETWORK_ERROR' }
      );
    }

    const text = await response.text();
    let payload = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = { raw: text };
      }
    }

    if (!response.ok) {
      const serverMsg = payload?.error || payload?.message || response.statusText || 'Request failed';
      if (response.status === 401) {
        throw new RemoteApiError(
          `Authentication failed (401) at ${baseUrl}${path}: ${serverMsg}. Verify OPENBAND_TOKEN or update via "openband remote set".`,
          { status: 401, code: 'UNAUTHORIZED', details: payload }
        );
      }
      if (response.status === 403) {
        if (/\berror(?: code)?[:\s]+1010\b|browser signature banned|>1010</i.test(text)) {
          throw new RemoteApiError(
            'Cloudflare Error 1010 (HTTP 403). Verify the client or proxy sends a descriptive application User-Agent.',
            { status: 403, code: 'CLOUDFLARE_1010' }
          );
        }
        const isMemoryEndpoint = path.startsWith('/api/v1/memory/') || path === '/api/v1/compare';
        const hint = isMemoryEndpoint
          ? 'This endpoint requires a Health Memory token (or OAuth token with memory opt-in) with sufficient read/write scope; read-only wearable tokens cannot access Health Memory.'
          : 'Ensure OPENBAND_TOKEN has read permission.';
        throw new RemoteApiError(
          `Access forbidden (403) at ${baseUrl}${path}: ${serverMsg}. ${hint}`,
          { status: 403, code: 'FORBIDDEN', details: payload }
        );
      }
      throw new RemoteApiError(
        `Remote server returned HTTP ${response.status} for ${path}: ${serverMsg}`,
        { status: response.status, code: 'HTTP_ERROR', details: payload }
      );
    }

    return payload;
  }

  async function requestWithUpgradeHint(path, options, featureLabel) {
    try {
      return await request(path, options);
    } catch (error) {
      if (error instanceof RemoteApiError && error.status === 404) {
        throw new RemoteApiError(
          `Remote server at ${baseUrl} returned HTTP 404 for ${path}. This endpoint requires a newer openband-server version; please upgrade your remote server to use ${featureLabel}.`,
          { status: 404, code: 'ENDPOINT_NOT_FOUND', details: error.details }
        );
      }
      throw error;
    }
  }

  return {
    baseUrl,
    healthz: () => request('/healthz', { auth: false }),
    status: () => request('/api/v1/status'),
    morningBrief: ({ date, baseline_days, days, include_all_bridges } = {}) =>
      requestWithUpgradeHint('/api/v1/brief', {
        params: {
          date,
          baseline_days: baseline_days ?? days,
          include_all_bridges: include_all_bridges ? 'true' : undefined
        }
      }, 'brief'),
    dailySummary: ({ date } = {}) => request('/api/v1/summary', { params: { date } }),
    personalBaseline: ({ date, baseline_days, include_all_bridges } = {}) =>
      requestWithUpgradeHint('/api/v1/personal-baseline', {
        params: {date, baseline_days, include_all_bridges: include_all_bridges ? 'true' : undefined}
      }, 'personal baseline'),
    recoveryBaseline: ({ date, baseline_days, days, include_all_bridges } = {}) =>
      request('/api/v1/recovery-baseline', {
        params: {
          date,
          baseline_days: baseline_days ?? days,
          include_all_bridges: include_all_bridges ? 'true' : undefined
        }
      }),
    sleepSummary: ({ date, baseline_days, days, include_all_bridges } = {}) =>
      request('/api/v1/sleep', {
        params: {
          date,
          baseline_days: baseline_days ?? days,
          include_all_bridges: include_all_bridges ? 'true' : undefined
        }
      }),
    healthTrend: ({ end_date, date, days, include_all_bridges } = {}) =>
      requestWithUpgradeHint('/api/v1/trend', {
        params: {
          end_date: end_date ?? date,
          days,
          include_all_bridges: include_all_bridges ? 'true' : undefined
        }
      }, 'trend/export commands'),
    compareEventImpact: ({ event, event_key, date, end_date, days, include_all_bridges, include_sensitive } = {}) =>
      requestWithUpgradeHint('/api/v1/compare', {
        params: {
          event: event ?? event_key,
          date: date ?? end_date,
          days,
          include_all_bridges: include_all_bridges ? 'true' : undefined,
          include_sensitive: include_sensitive ? 'true' : undefined
        }
      }, 'compare'),
    heartRateTrend: ({ end_date, date, days } = {}) =>
      request('/api/v1/heart-rate', { params: { end_date: end_date ?? date, days } }),
    heartRateSamples: ({ date, start_time, end_time, summary_only } = {}) =>
      request('/api/v1/heart-rate', {
        params: {
          date,
          samples: 'true',
          start_time,
          end_time,
          summary_only: summary_only ? 'true' : undefined
        }
      }),
    workouts: ({ end_date, date, days, include_minutes, max_hr, limit } = {}) =>
      request('/api/v1/workouts', {
        params: {
          end_date: end_date ?? date,
          days,
          include_minutes: include_minutes ? 'true' : undefined,
          max_hr,
          limit
        }
      }),
    catalog: ({ date } = {}) => request('/api/v1/catalog', { params: { date } }),
    records: ({ kind, date, offset, limit, start_time, end_time, summary_only } = {}) =>
      request('/api/v1/records', {
        params: {
          kind,
          date,
          offset,
          limit,
          start_time,
          end_time,
          summary_only: summary_only ? 'true' : undefined
        }
      }),
    memoryStatus: () =>
      requestWithUpgradeHint('/api/v1/memory/context', {
        params: { status_only: 'true' }
      }, 'memory commands'),
    memoryContext: ({ date, days, include_sensitive, status_only } = {}) =>
      requestWithUpgradeHint('/api/v1/memory/context', {
        params: {
          date,
          days,
          include_sensitive: include_sensitive ? 'true' : undefined,
          status_only: status_only ? 'true' : undefined
        }
      }, 'memory commands'),
    memoryProfile: ({ date, include_sensitive } = {}) =>
      requestWithUpgradeHint('/api/v1/memory/profile', {
        params: {
          date,
          include_sensitive: include_sensitive ? 'true' : undefined
        }
      }, 'memory commands'),
    memoryQuery: ({ start_date, end_date, from, to, kind, key, include_sensitive, include_revisions, offset, limit } = {}) =>
      requestWithUpgradeHint('/api/v1/memory/query', {
        params: {
          start_date: start_date ?? from,
          end_date: end_date ?? to,
          kind,
          key,
          include_sensitive: include_sensitive ? 'true' : undefined,
          include_revisions: include_revisions ? 'true' : undefined,
          offset,
          limit
        }
      }, 'memory commands'),
    memorySettings: ({ mode, confirmed } = {}) =>
      requestWithUpgradeHint('/api/v1/memory/settings', {
        method: 'POST',
        body: {
          ...(mode !== undefined ? { mode } : {}),
          ...(confirmed !== undefined ? { confirmed: Boolean(confirmed) } : {})
        }
      }, 'memory commands'),
    memoryLog: ({ kind, type, entries, key, value, day, date, time, confirmed } = {}) =>
      requestWithUpgradeHint('/api/v1/memory/log', {
        method: 'POST',
        body: {
          kind: kind ?? type,
          ...(entries
            ? { entries }
            : {
                key,
                value,
                ...(day ?? date ? { day: day ?? date } : {}),
                ...(time ? { time } : {})
              }),
          confirmed: Boolean(confirmed)
        }
      }, 'memory commands')
  };
}

export function createRemoteAdapter(client) {
  return {
    getMorningBrief: ({ date, baseline_days, include_all_bridges } = {}) =>
      client.morningBrief({ date, baseline_days, include_all_bridges }),
    getDailySummary: ({ date } = {}) => client.dailySummary({ date }),
    getPersonalBaseline: args => client.personalBaseline(args),
    getRecoveryBaseline: ({ date, baseline_days, include_all_bridges } = {}) =>
      client.recoveryBaseline({ date, baseline_days, include_all_bridges }),
    getWorkouts: ({ end_date, days, include_minutes, max_hr } = {}) =>
      client.workouts({ end_date, days, include_minutes, max_hr }),
    getSleepSummary: ({ date, baseline_days, include_all_bridges } = {}) =>
      client.sleepSummary({ date, baseline_days, include_all_bridges }),
    getHealthTrend: ({ end_date, days, include_all_bridges } = {}) =>
      client.healthTrend({ end_date, days, include_all_bridges }),
    compareEventImpact: ({ event_key, event, date, days, include_all_bridges, include_sensitive } = {}) =>
      client.compareEventImpact({
        event: event ?? event_key,
        date,
        days,
        include_all_bridges,
        include_sensitive
      }),
    getHeartRateTrend: ({ end_date, days } = {}) =>
      client.heartRateTrend({ end_date, days }),
    getHeartRateSamples: ({ date, start_time, end_time, summary_only } = {}) =>
      client.heartRateSamples({ date, start_time, end_time, summary_only }),
    getWearableDataCatalog: ({ date } = {}) =>
      client.catalog({ date }),
    getWearableRecords: ({ kind, date, offset, limit, start_time, end_time, summary_only } = {}) =>
      client.records({ kind, date, offset, limit, start_time, end_time, summary_only })
  };
}

export async function registerMuse(rawUrl, timeoutMs = DEFAULT_TIMEOUT_MS) {
  let target;
  try { target = new URL(rawUrl); } catch { throw new Error('Provide --url https://YOUR-WORKER.workers.dev'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname);
  if ((target.protocol !== 'https:' && !(local && target.protocol === 'http:')) ||
      target.username || target.password || target.search || target.hash ||
      !['/', '/mcp', '/mcp/'].includes(target.pathname))
    throw new Error('Use a trusted HTTPS origin or its /mcp endpoint without credentials or query parameters.');

  const scope = 'openband:read openband:memory:read';
  const response = await fetch(target.origin + '/oauth/register', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
    headers: { 'User-Agent': USER_AGENT, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_name: 'Meta Muse',
      redirect_uris: [
        'https://agent.meta.ai/api/hatch/oauth/callback',
        'https://muse.ai/api/hatch/oauth/callback'
      ],
      token_endpoint_auth_method: 'client_secret_post',
      scope
    })
  });
  if (!response.ok) throw new Error('Muse registration failed (HTTP ' + response.status + ').');
  const client = await response.json();
  if (client.scope !== scope) throw new Error('Check the server OAuth memory grant. Muse setup expects read-only personal access.');
  if (client.token_endpoint_auth_method !== 'client_secret_post' ||
      ![client.client_id,client.client_secret].every(v => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,512}$/.test(v)))
    throw new Error('Unexpected OAuth registration response.');
  return {endpoint: target.origin + '/mcp', client_id: client.client_id, client_secret: client.client_secret,
    token_endpoint_auth_method: client.token_endpoint_auth_method, scope};
}
