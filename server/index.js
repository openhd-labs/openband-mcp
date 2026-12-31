#!/usr/bin/env node
import {fixedZone, zoneInfo} from '../shared/timezone.js';
import { createMemoryAccounts } from './memory.js';
import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { openCache } from '../shared/cache.js';
import {
  WEARABLE_KINDS,
  syncBatchSchema,
  validDay
} from '../shared/schema.js';
import {
  MEMORY_ALL_KEYS,
  MEMORY_EVENT_KEYS,
  MEMORY_KINDS,
  MEMORY_MODES,
  SENSITIVE_MEMORY_KEYS,
  openHealthMemoryFromDb,
  parseMemoryLogPayload
} from '../shared/health-memory-core.js';
import { hostedMemory } from '../shared/memory-accounts.js';
import {
  compareEventImpact,
  dailySummary,
  healthTrend,
  heartRateSamples,
  heartRateTrend,
  morningBrief,
  recoveryBaseline, personalBaseline,
  resolveDefaultDay,
  seedDemo,
  sleepSummary,
  wearableCatalog,
  wearableRecords,
  workoutSessions
} from '../shared/queries.js';
import {
  createCacheAdapter,
  createOpenBandMcpServer
} from '../shared/mcp-tools.js';
import { createOAuthController, oauthCorsHeaders } from './oauth.js';
import { createBridgeHub } from './bridge-hub.js';

const MAX_SYNC_BODY_BYTES = 4 * 1024 * 1024;

export function timingSafeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  if (!provided || !expected) return false;
  const providedDigest = createHash('sha256').update(provided, 'utf8').digest();
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

function extractBearerToken(authorizationHeader) {
  if (typeof authorizationHeader !== 'string') return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(authorizationHeader);
  return match ? match[1] : null;
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = MAX_SYNC_BODY_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const error = new Error(`Request body exceeded ${maxBytes} bytes limit.`);
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks, total).toString('utf8');
  if (!text.trim()) {
    const error = new Error('Request body must be non-empty JSON.');
    error.statusCode = 400;
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    const error = new Error('Malformed JSON request body.');
    error.statusCode = 400;
    throw error;
  }
}

function parseIntParam(raw, fallback, min, max, name) {
  if (raw === null || raw === '') return fallback;
  if (!/^-?\d+$/.test(raw)) {
    const error = new Error(`Query parameter "${name}" must be an integer.`);
    error.statusCode = 400;
    throw error;
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    const error = new Error(`Query parameter "${name}" must be between ${min} and ${max}.`);
    error.statusCode = 400;
    throw error;
  }
  return value;
}

function parseBoolParam(raw, fallback = false) {
  if (raw === null || raw === '') return fallback;
  return raw === 'true' || raw === '1' || raw === 'yes';
}

function parseOptionalDayParam(raw, name = 'date') {
  if (raw === null || raw === '') return undefined;
  if (!validDay(raw)) {
    const error = new Error(`Query parameter "${name}" must be a valid YYYY-MM-DD date.`);
    error.statusCode = 400;
    throw error;
  }
  return raw;
}

export function createOpenBandServer(config = {}) {
  const ingestToken = config.ingestToken ?? process.env.OPENBAND_INGEST_TOKEN ?? '';
  const readToken = config.readToken ?? process.env.OPENBAND_READ_TOKEN ?? '';

  if (!ingestToken || !readToken) {
    throw new Error('OPENBAND_INGEST_TOKEN and OPENBAND_READ_TOKEN must both be configured.');
  }
  if (timingSafeTokenEqual(ingestToken, readToken)) {
    throw new Error('OPENBAND_INGEST_TOKEN and OPENBAND_READ_TOKEN must be distinct tokens.');
  }

  const dataDir = config.dataDir !== undefined
    ? config.dataDir
    : (process.env.OPENBAND_DATA_DIR ?? '/data');
  const shouldSeedDemo = config.seedDemo !== undefined
    ? Boolean(config.seedDemo)
    : process.env.OPENBAND_SEED_DEMO === 'true';
  const defaultTimezone = fixedZone(config.defaultTimezone ?? process.env.OPENBAND_TIMEZONE);
  const scopedAccounts = createMemoryAccounts(config.memoryAccounts ?? process.env.OPENBAND_MEMORY_ACCOUNTS ?? [], {
    dataDir, defaultTimezone, equal: timingSafeTokenEqual,
    reserved: [readToken, ingestToken, config.oauthPasscode ?? process.env.OPENBAND_OAUTH_PASSCODE,
      config.oauthSecret ?? process.env.OPENBAND_OAUTH_SECRET]
  });
  const accounts = hostedMemory(scopedAccounts, {
    enabled: config.memoryEnabled ?? process.env.OPENBAND_MEMORY_ENABLED,
    bearerRole: config.memoryRole ?? process.env.OPENBAND_MEMORY_ROLE,
    passcode: config.oauthPasscode ?? process.env.OPENBAND_OAUTH_PASSCODE,
    readToken, ingestToken, equal: timingSafeTokenEqual,
    openPersonal: () => ({
      cache, timezone: defaultTimezone,
      memory: openHealthMemoryFromDb(cache.db, {
        timezone: () => zoneInfo(cache, null, defaultTimezone).timezone, location: 'server', tablePrefix: 'personal_', ownsDb: false
      })
    }),
    subject: config.oauthMemorySubject ?? process.env.OPENBAND_OAUTH_MEMORY_SUBJECT ?? '',
    role: config.oauthMemoryRole ?? process.env.OPENBAND_OAUTH_MEMORY_ROLE ?? ''
  });
  const cache = openCache(dataDir);
  if (shouldSeedDemo && cache.isEmpty()) {
    seedDemo(cache, new Date(), { timezone: defaultTimezone ?? undefined });
  }

  const oauth = createOAuthController({
    readToken,
    oauthPasscode: config.oauthPasscode ?? process.env.OPENBAND_OAUTH_PASSCODE ?? '',
    oauthSecret: config.oauthSecret ?? process.env.OPENBAND_OAUTH_SECRET ?? '',
    publicUrl: config.publicUrl ?? process.env.OPENBAND_PUBLIC_URL ?? '',
    dataDir,
    db: cache.db,
    memoryGrant: accounts.oauthGrant
  });

  function authorize(req, requiredRole) {
    const token = extractBearerToken(req.headers.authorization);
    if (!token) {
      return { ok: false, status: 401, error: 'Unauthorized: missing or malformed Bearer token.' };
    }
    const isIngest = timingSafeTokenEqual(token, ingestToken);
    const isRead = timingSafeTokenEqual(token, readToken);

    if (requiredRole === 'ingest') {
      if (isIngest) return { ok: true, role: 'ingest' };
      if (isRead || oauth.verifyAccessToken(token)) {
        return { ok: false, status: 403, error: 'Forbidden: read token cannot access write endpoint.' };
      }
      return { ok: false, status: 401, error: 'Unauthorized: invalid Bearer token.' };
    }

    if (isRead) return { ok: true, role: 'read', authMethod: 'static_bearer' };
    if (oauth.verifyAccessToken(token)) return { ok: true, role: 'read', authMethod: 'oauth21' };
    if (isIngest) return { ok: false, status: 403, error: 'Forbidden: ingest token cannot access read endpoint.' };
    return { ok: false, status: 401, error: 'Unauthorized: invalid Bearer token.' };
  }

  function resolveMemoryAccess(req) {
    const token = extractBearerToken(req.headers.authorization);
    if (!token) {
      return { ok: false, status: 401, error: 'Unauthorized: missing or malformed Bearer token.' };
    }
    const direct = accounts.resolve(token, false);
    if (direct) {
      return { ok: true, account: { ...direct, authMethod: 'memory_token' } };
    }
    const oauthPayload = oauth.verifyAccessToken(token);
    if (oauthPayload) {
      const liveGrant = oauth.resolveOAuthMemoryGrant(oauthPayload);
      if (liveGrant) {
        const subjectAccount = accounts.resolveSubject(liveGrant.subject, liveGrant.role);
        if (subjectAccount) {
          return { ok: true, account: { ...subjectAccount, authMethod: 'oauth21' } };
        }
      }
      return {
        ok: false,
        status: 403,
        error: 'Forbidden: Health Memory requires a memory account credential or enabled OAuth memory opt-in.'
      };
    }
    if (timingSafeTokenEqual(token, readToken) || timingSafeTokenEqual(token, ingestToken)) {
      return {
        ok: false,
        status: 403,
        error: 'Forbidden: Health Memory requires a memory account credential or enabled OAuth memory opt-in.'
      };
    }
    return { ok: false, status: 401, error: 'Unauthorized: invalid Bearer token.' };
  }

  const bridgeHub = createBridgeHub({
    authorize,
    cache,
    timeoutMs: config.onDemandTimeoutMs,
    cooldownMs: config.onDemandCooldownMs,
    heartbeatIntervalMs: config.heartbeatIntervalMs,
    staleConnectionMs: config.staleConnectionMs
  });

  function buildMeta(requestedBridge = null, onDemandResult = null, store = cache) {
    const status = store.syncStatus(requestedBridge);
    const isPrimaryStore = store === cache;
    const isDemo = !status.has_real_data && status.active_bridge === 'demo';
    const syncState = status.has_real_data
      ? 'synced'
      : isDemo
        ? 'demo'
        : 'empty';
    return {
      source: isDemo ? 'synthetic_demo' : 'openband_server',
      sync_state: syncState,
      last_successful_sync: status.synced_at,
      active_bridge: status.active_bridge,
      ...(isPrimaryStore ? { bridge_online: bridgeHub.isBridgeOnline(requestedBridge) } : {}),
      ...(isPrimaryStore && onDemandResult ? { on_demand_sync: onDemandResult } : {}),
      next_step: syncState === 'empty'
        ? 'Configure the OpenBand APP to sync data to this server.'
        : null
    };
  }

  function buildAdapter(requestedBridge = null, account) {
    const store = account?.cache ?? cache;
    const isPrimaryStore = store === cache;
    return createCacheAdapter({
      cache: store,
      bridge: requestedBridge,
      timezone: account?.timezone ?? defaultTimezone,
      refresh: isPrimaryStore
        ? () => bridgeHub.requestSync({ bridge: requestedBridge, reason: 'mcp_tool' })
        : null,
      meta: (syncResult, activeBridge) =>
        buildMeta(activeBridge, isPrimaryStore ? syncResult : null, store)
    });
  }

  async function handleMcpRequest(req, res, requestedBridge, account) {
    if (req.method === 'DELETE') {
      res.writeHead(204, {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      res.end();
      return;
    }

    if (req.method !== 'POST') {
      sendJson(
        res,
        405,
        {
          jsonrpc: '2.0',
          error: {
            code: -32000,
            message: 'Method Not Allowed: stateless Streamable HTTP MCP endpoint accepts POST.'
          },
          id: null
        },
        { Allow: 'POST, DELETE' }
      );
      return;
    }

    const mcpServer = createOpenBandMcpServer(buildAdapter(requestedBridge, account), {
      memory: account?.memory,
      memoryReadOnly: account?.role === 'read',
      name: 'openband-server',
      updates: { healthMemory: accounts.status(account), deployment:'docker', automatic: process.env.OPENBAND_UPDATE_CHECK === 'true' }
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    });

    res.on('close', () => {
      transport.close().catch(() => {});
      mcpServer.close().catch(() => {});
    });

    await mcpServer.connect(transport);
    await transport.handleRequest(req, res);
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;
    const requestedBridge = url.searchParams.get('bridge') || null;

    if (await oauth.handleRequest(req, res, url)) {
      return;
    }

    if (pathname === '/healthz') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { ok: false, error: 'Method not allowed.' }, { Allow: 'GET, HEAD' });
        return;
      }
      if (req.method === 'HEAD') {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        });
        res.end();
        return;
      }
      sendJson(res, 200, { ok: true, service: 'openband-server', runtime: 'self-hosted' });
      return;
    }

    if (pathname === '/api/v1/sync') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'Method not allowed.' }, { Allow: 'POST' });
        return;
      }
      const auth = authorize(req, 'ingest');
      if (!auth.ok) {
        sendJson(res, auth.status, { ok: false, error: auth.error });
        return;
      }
      const body = await readJsonBody(req);
      if (body !== null && typeof body === 'object' && 'dry_run' in body && typeof body.dry_run !== 'boolean') {
        sendJson(res, 400, {
          ok: false,
          error: 'Invalid sync batch payload.',
          issues: [{ path: 'dry_run', message: 'Expected boolean.' }]
        });
        return;
      }
      const dryRun = body?.dry_run === true;
      const parsed = syncBatchSchema.safeParse(body);
      if (!parsed.success) {
        sendJson(res, 400, {
          ok: false,
          error: 'Invalid sync batch payload.',
          issues: parsed.error.issues.slice(0, 12).map(issue => ({
            path: issue.path.join('.'),
            message: issue.message
          }))
        });
        return;
      }
      const batch = parsed.data;
      if (dryRun) {
        sendJson(res, 200, {
          ok: true,
          dry_run: true,
          bridge: batch.bridge,
          accepted: 0,
          cursor: batch.cursor
        });
        return;
      }
      const result = cache.ingest(batch.bridge, batch, new Date().toISOString(), {
        subjectId: batch.subject_id
      });
      bridgeHub.markIngested(result.bridge);
      sendJson(res, 200, {
        ok: true,
        bridge: result.bridge,
        accepted: result.accepted,
        cursor: result.cursor,
        synced_at: result.synced_at
      });
      return;
    }

    if (pathname === '/api/v1/memory-sync') {
      const account = accounts.resolve(extractBearerToken(req.headers.authorization), true);
      if (!account || url.searchParams.get('subject') !== account.subject) {
        sendJson(res,401,{error:'Memory sync requires matching account credentials.'});
        return;
      }
      if (req.method === 'GET') {
        sendJson(res,200,{ subject:account.subject, records:account.memory.sync.snapshot() });
      } else if (req.method === 'POST') {
        const rows = await readJsonBody(req);
        const result = account.memory.sync.merge(rows);
        sendJson(res,200,{ subject:account.subject, ...result });
      } else sendJson(res,405,{error:'Expected GET or POST.'});
      return;
    }

    if (pathname === '/mcp') {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { ...oauthCorsHeaders(), 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      const token = extractBearerToken(req.headers.authorization);
      let account = accounts.resolve(token);
      if (!account && token) {
        const oauthPayload = oauth.verifyAccessToken(token);
        if (oauthPayload) {
          const liveGrant = oauth.resolveOAuthMemoryGrant(oauthPayload);
          if (liveGrant) {
            account = accounts.resolveSubject(liveGrant.subject, liveGrant.role);
          }
        }
      }
      if (account && ((!account.personal && requestedBridge) || url.searchParams.has('subject_id'))) {
        sendJson(res,403,{ok:false,error:'Account scope cannot be changed.'});
        return;
      }
      const auth = account ? {ok:true} : authorize(req, 'read');
      if (!auth.ok) {
        const extraHeaders = {
          ...oauthCorsHeaders(),
          ...(auth.status === 401 ? { 'WWW-Authenticate': oauth.buildWwwAuthenticateHeader(req) } : {})
        };
        sendJson(res, auth.status, { ok: false, error: auth.error }, extraHeaders);
        return;
      }
      for (const [k, v] of Object.entries(oauthCorsHeaders())) {
        res.setHeader(k, v);
      }
      await handleMcpRequest(req, res, requestedBridge, account);
      return;
    }

    if (pathname === '/api/v1/compare') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'Method not allowed.' }, { Allow: 'GET' });
        return;
      }
      const memAuth = resolveMemoryAccess(req);
      if (!memAuth.ok) {
        sendJson(res, memAuth.status, { ok: false, error: memAuth.error });
        return;
      }
      if (requestedBridge || url.searchParams.has('subject_id')) {
        sendJson(res, 403, { ok: false, error: 'Account scope cannot be changed.' });
        return;
      }
      const eventKey = url.searchParams.get('event') ?? url.searchParams.get('event_key') ?? '';
      if (!eventKey || !MEMORY_EVENT_KEYS.includes(eventKey)) {
        sendJson(res, 400, {
          ok: false,
          error: `Query parameter "event" must be one of: ${MEMORY_EVENT_KEYS.join(', ')}.`
        });
        return;
      }
      const includeSensitive = parseBoolParam(url.searchParams.get('include_sensitive'), false);
      if (memAuth.account.role === 'read' && (includeSensitive || SENSITIVE_MEMORY_KEYS.has(eventKey))) {
        sendJson(res, 403, { ok: false, error: 'This role only permits current non-sensitive records.' });
        return;
      }
      const requestedDate = parseOptionalDayParam(
        url.searchParams.get('date') ?? url.searchParams.get('end_date'),
        'date'
      );
      const days = parseIntParam(url.searchParams.get('days'), 30, 1, 90, 'days');
      const includeAllBridges = parseBoolParam(url.searchParams.get('include_all_bridges'), false);
      const endDay = requestedDate ?? resolveDefaultDay(
        memAuth.account.cache,
        null,
        'sleep',
        memAuth.account.timezone ?? defaultTimezone
      );
      sendJson(res, 200, {
        ...compareEventImpact(memAuth.account.cache, memAuth.account.memory, {
          eventKey,
          endDay,
          days,
          includeAllBridges,
          includeSensitive
        }),
        ...buildMeta(null, null, memAuth.account.cache)
      });
      return;
    }

    if (pathname.startsWith('/api/v1/memory/')) {
      const memAuth = resolveMemoryAccess(req);
      if (!memAuth.ok) {
        sendJson(res, memAuth.status, { ok: false, error: memAuth.error });
        return;
      }
      const { account } = memAuth;

      if (pathname === '/api/v1/memory/context') {
        if (req.method !== 'GET') {
          sendJson(res, 405, { ok: false, error: 'Method not allowed.' }, { Allow: 'GET' });
          return;
        }
        const statusOnly = parseBoolParam(url.searchParams.get('status_only'), false);
        const includeSensitive = parseBoolParam(url.searchParams.get('include_sensitive'), false);
        if (account.role === 'read' && includeSensitive) {
          sendJson(res, 403, { ok: false, error: 'This role only permits current non-sensitive records.' });
          return;
        }
        if (statusOnly) {
          sendJson(res, 200, account.memory.statusInfo());
          return;
        }
        const date = parseOptionalDayParam(url.searchParams.get('date'), 'date');
        const days = parseIntParam(url.searchParams.get('days'), 3, 1, 90, 'days');
        sendJson(res, 200, account.memory.context({
          ...(date ? { date } : {}),
          days,
          include_sensitive: includeSensitive
        }));
        return;
      }

      if (pathname === '/api/v1/memory/profile') {
        if (req.method !== 'GET') {
          sendJson(res, 405, { ok: false, error: 'Method not allowed.' }, { Allow: 'GET' });
          return;
        }
        const includeSensitive = parseBoolParam(url.searchParams.get('include_sensitive'), false);
        if (account.role === 'read' && includeSensitive) {
          sendJson(res, 403, { ok: false, error: 'This role only permits current non-sensitive records.' });
          return;
        }
        const date = parseOptionalDayParam(url.searchParams.get('date'), 'date')
          ?? account.memory.statusInfo().local_today;
        sendJson(res, 200, {
          mode: account.memory.mode(),
          profile: account.memory.profile(date, includeSensitive)
        });
        return;
      }

      if (pathname === '/api/v1/memory/query') {
        if (req.method !== 'GET') {
          sendJson(res, 405, { ok: false, error: 'Method not allowed.' }, { Allow: 'GET' });
          return;
        }
        const includeSensitive = parseBoolParam(url.searchParams.get('include_sensitive'), false);
        const includeRevisions = parseBoolParam(url.searchParams.get('include_revisions'), false);
        if (account.role === 'read' && (includeSensitive || includeRevisions)) {
          sendJson(res, 403, { ok: false, error: 'This role only permits current non-sensitive records.' });
          return;
        }
        const startDate = parseOptionalDayParam(
          url.searchParams.get('start_date') ?? url.searchParams.get('from'),
          'start_date'
        );
        const endDate = parseOptionalDayParam(
          url.searchParams.get('end_date') ?? url.searchParams.get('to'),
          'end_date'
        );
        const kind = url.searchParams.get('kind') || null;
        if (kind && !MEMORY_KINDS.includes(kind)) {
          sendJson(res, 400, { ok: false, error: `Query parameter "kind" must be one of: ${MEMORY_KINDS.join(', ')}.` });
          return;
        }
        const key = url.searchParams.get('key') || null;
        if (key && !MEMORY_ALL_KEYS.includes(key)) {
          sendJson(res, 400, { ok: false, error: `Invalid memory key "${key}".` });
          return;
        }
        const offset = parseIntParam(url.searchParams.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER, 'offset');
        const limit = parseIntParam(url.searchParams.get('limit'), 50, 1, 100, 'limit');
        try {
          sendJson(res, 200, account.memory.query({
            ...(startDate ? { start_date: startDate } : {}),
            ...(endDate ? { end_date: endDate } : {}),
            kind,
            key,
            include_sensitive: includeSensitive,
            include_revisions: includeRevisions,
            offset,
            limit
          }));
        } catch (error) {
          sendJson(res, 400, { ok: false, error: error.message });
        }
        return;
      }

      if (pathname === '/api/v1/memory/settings') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'Method not allowed.' }, { Allow: 'POST' });
          return;
        }
        if (account.role !== 'write') {
          sendJson(res, 403, { ok: false, error: 'Forbidden: memory write role required.' });
          return;
        }
        const body = await readJsonBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendJson(res, 400, { ok: false, error: 'Request body must be a JSON object.' });
          return;
        }
        if (body.mode === undefined) {
          sendJson(res, 200, account.memory.statusInfo());
          return;
        }
        if (typeof body.mode !== 'string' || !MEMORY_MODES.includes(body.mode)) {
          sendJson(res, 400, { ok: false, error: `Invalid mode. Expected one of: ${MEMORY_MODES.join(', ')}.` });
          return;
        }
        try {
          sendJson(res, 200, account.memory.configure(body.mode, body.confirmed === true));
        } catch (error) {
          sendJson(res, 400, { ok: false, error: error.message });
        }
        return;
      }

      if (pathname === '/api/v1/memory/log') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'Method not allowed.' }, { Allow: 'POST' });
          return;
        }
        if (account.role !== 'write') {
          sendJson(res, 403, { ok: false, error: 'Forbidden: memory write role required.' });
          return;
        }
        const body = await readJsonBody(req);
        const { kind, entries, confirmed } = parseMemoryLogPayload(body);
        try {
          sendJson(res, 200, account.memory.save(kind, { entries, confirmed }));
        } catch (error) {
          const status = /paused/i.test(error.message) ? 409 : 400;
          sendJson(res, status, { ok: false, error: error.message });
        }
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found.' });
      return;
    }

    if (pathname.startsWith('/api/v1/')) {
      const auth = authorize(req, 'read');
      if (!auth.ok) {
        sendJson(res, auth.status, { ok: false, error: auth.error });
        return;
      }
      if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'Method not allowed.' }, { Allow: 'GET' });
        return;
      }

      if (pathname === '/api/v1/status') {
        const status = cache.syncStatus(requestedBridge);
        const meta = buildMeta(requestedBridge);
        sendJson(res, 200, {
          ok: true,
          service: 'openband-server',
          ...meta,
          subject_id: status.subject_id,
          cursor: status.cursor,
          timezone: status.timezone,
          has_real_data: status.has_real_data,
          bridges: status.bridges,
          bridge_realtime: bridgeHub.statusSummary()
        });
        return;
      }

      const allowRefresh = parseBoolParam(url.searchParams.get('refresh'), true);
      const forceRefresh = parseBoolParam(url.searchParams.get('force_refresh'), false);
      const onDemand = allowRefresh
        ? await bridgeHub.requestSync({
          bridge: requestedBridge,
          reason: `rest:${pathname}`,
          force: forceRefresh
        })
        : { status: 'skipped', waited_ms: 0 };

      if (pathname === '/api/v1/summary') {
        const requestedDate = parseOptionalDayParam(url.searchParams.get('date'), 'date');
        const day = requestedDate ?? resolveDefaultDay(cache, requestedBridge, 'sleep', defaultTimezone);
        sendJson(res, 200, {
          ...dailySummary(cache, requestedBridge, day),
          ...buildMeta(requestedBridge, onDemand)
        });
        return;
      }

      if (pathname === '/api/v1/brief') {
        const requestedDate = parseOptionalDayParam(url.searchParams.get('date'), 'date');
        const daysParam = url.searchParams.get('baseline_days') ?? url.searchParams.get('days');
        const baselineDays = parseIntParam(daysParam, 30, 1, 90, 'baseline_days');
        const includeAllBridges = parseBoolParam(url.searchParams.get('include_all_bridges'), false);
        const day = requestedDate ?? resolveDefaultDay(cache, requestedBridge, 'sleep', defaultTimezone);
        sendJson(res, 200, {
          ...morningBrief(cache, requestedBridge, day, baselineDays, { includeAllBridges, timezone: defaultTimezone }),
          ...buildMeta(requestedBridge, onDemand)
        });
        return;
      }

      if (pathname === '/api/v1/recovery-baseline' || pathname === '/api/v1/personal-baseline') {
        const calculate = pathname === '/api/v1/personal-baseline' ? personalBaseline : recoveryBaseline;
        const requestedDate = parseOptionalDayParam(url.searchParams.get('date'), 'date');
        const daysParam = url.searchParams.get('baseline_days') ?? url.searchParams.get('days');
        const baselineDays = parseIntParam(daysParam, 30, 1, 90, 'baseline_days');
        const includeAllBridges = parseBoolParam(url.searchParams.get('include_all_bridges'), false);
        const day = requestedDate ?? resolveDefaultDay(cache, requestedBridge, 'sleep', defaultTimezone);
        sendJson(res, 200, {
          ...calculate(cache, requestedBridge, day, baselineDays, { includeAllBridges, timezone: defaultTimezone }),
          ...buildMeta(requestedBridge, onDemand)
        });
        return;
      }

      if (pathname === '/api/v1/sleep') {
        const requestedDate = parseOptionalDayParam(url.searchParams.get('date'), 'date');
        const daysParam = url.searchParams.get('baseline_days') ?? url.searchParams.get('days');
        const baselineDays = parseIntParam(daysParam, 30, 1, 90, 'baseline_days');
        const includeAllBridges = parseBoolParam(url.searchParams.get('include_all_bridges'), false);
        const day = requestedDate ?? resolveDefaultDay(cache, requestedBridge, 'sleep', defaultTimezone);
        sendJson(res, 200, {
          ...sleepSummary(cache, requestedBridge, day, baselineDays, { includeAllBridges }),
          ...buildMeta(requestedBridge, onDemand)
        });
        return;
      }

      if (pathname === '/api/v1/trend') {
        const requestedEnd = parseOptionalDayParam(
          url.searchParams.get('end_date') ?? url.searchParams.get('date'),
          'end_date'
        );
        const days = parseIntParam(url.searchParams.get('days'), 7, 1, 90, 'days');
        const includeAllBridges = parseBoolParam(url.searchParams.get('include_all_bridges'), false);
        const endDay = requestedEnd ?? resolveDefaultDay(cache, requestedBridge, 'sleep', defaultTimezone);
        sendJson(res, 200, {
          ...healthTrend(cache, requestedBridge, endDay, days, { includeAllBridges }),
          ...buildMeta(requestedBridge, onDemand)
        });
        return;
      }

      if (pathname === '/api/v1/heart-rate') {
        const samplesMode = parseBoolParam(url.searchParams.get('samples'), false) ||
          url.searchParams.get('mode') === 'samples';
        if (samplesMode) {
          const requestedDate = parseOptionalDayParam(
            url.searchParams.get('date') ?? url.searchParams.get('end_date'),
            'date'
          );
          const startTime = url.searchParams.get('start_time')?.trim() || undefined;
          const endTime = url.searchParams.get('end_time')?.trim() || undefined;
          const summaryOnly = parseBoolParam(url.searchParams.get('summary_only'), false);
          const day = requestedDate ?? resolveDefaultDay(cache, requestedBridge, 'heart_rate', defaultTimezone);
          sendJson(res, 200, {
            ...heartRateSamples(cache, requestedBridge, day, { timezone: defaultTimezone, startTime, endTime, summaryOnly }),
            ...buildMeta(requestedBridge, onDemand)
          });
          return;
        }
        const requestedEnd = parseOptionalDayParam(
          url.searchParams.get('end_date') ?? url.searchParams.get('date'),
          'end_date'
        );
        const days = parseIntParam(url.searchParams.get('days'), 7, 1, 90, 'days');
        const endDay = requestedEnd ?? resolveDefaultDay(cache, requestedBridge, 'heart_rate', defaultTimezone);
        sendJson(res, 200, {
          ...heartRateTrend(cache, requestedBridge, endDay, days),
          ...buildMeta(requestedBridge, onDemand)
        });
        return;
      }

      if (pathname === '/api/v1/workouts') {
        const requestedEnd = parseOptionalDayParam(
          url.searchParams.get('end_date') ?? url.searchParams.get('date'),
          'end_date'
        );
        const days = parseIntParam(url.searchParams.get('days'), 14, 1, 90, 'days');
        const includeMinutes = parseBoolParam(url.searchParams.get('include_minutes'), false);
        const limit = parseIntParam(url.searchParams.get('limit'), 50, 1, 200, 'limit');
        const maxHr = parseIntParam(url.searchParams.get('max_hr'), 190, 100, 240, 'max_hr');
        const endDay = requestedEnd ?? resolveDefaultDay(cache, requestedBridge, 'workout', defaultTimezone);
        sendJson(res, 200, {
          ...workoutSessions(cache, requestedBridge, endDay, days, { includeMinutes, limit, maxHr }),
          ...buildMeta(requestedBridge, onDemand)
        });
        return;
      }

      if (pathname === '/api/v1/catalog') {
        const requestedDate = parseOptionalDayParam(url.searchParams.get('date'), 'date');
        const day = requestedDate ?? resolveDefaultDay(cache, requestedBridge, 'device_capabilities', defaultTimezone);
        sendJson(res, 200, {
          ...wearableCatalog(cache, requestedBridge, day),
          ...buildMeta(requestedBridge, onDemand)
        });
        return;
      }

      if (pathname === '/api/v1/records') {
        const kind = url.searchParams.get('kind');
        if (!kind || !WEARABLE_KINDS.includes(kind)) {
          sendJson(res, 400, {
            ok: false,
            error: `Query parameter "kind" must be one of: ${WEARABLE_KINDS.join(', ')}.`
          });
          return;
        }
        const requestedDate = parseOptionalDayParam(url.searchParams.get('date'), 'date');
        const offset = parseIntParam(url.searchParams.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER, 'offset');
        const limit = parseIntParam(url.searchParams.get('limit'), 48, 1, 128, 'limit');
        const startTime = url.searchParams.get('start_time')?.trim() || undefined;
        const endTime = url.searchParams.get('end_time')?.trim() || undefined;
        const summaryOnly = parseBoolParam(url.searchParams.get('summary_only'), false);
        const day = requestedDate ?? resolveDefaultDay(cache, requestedBridge, kind, defaultTimezone);
        sendJson(res, 200, {
          ...wearableRecords(cache, requestedBridge, kind, day, { offset, limit, timezone: defaultTimezone, startTime, endTime, summaryOnly }),
          ...buildMeta(requestedBridge, onDemand)
        });
        return;
      }
    }

    sendJson(res, 404, { ok: false, error: 'Not found.' });
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch(error => {
      if (res.headersSent) {
        res.end();
        return;
      }
      const status = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      const message = status >= 500 ? 'Internal server error.' : error.message;
      if (status >= 500) {
        console.error('openband-server error:', error?.message ?? error);
      }
      sendJson(res, status, { ok: false, error: message });
    });
  });

  server.on('upgrade', (req, socket, head) => {
    bridgeHub.handleUpgrade(req, socket, head);
  });

  return {
    server,
    cache,
    bridgeHub,
    close() {
      bridgeHub.close();
      return new Promise((resolve, reject) => {
        server.close(error => {
          try {
            accounts.close();
            cache.close();
          } catch {
            // Ignore duplicate close.
          }
          if (error) reject(error);
          else resolve();
        });
      });
    }
  };
}

const isMainModule = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

if (isMainModule) {
  const port = Number.parseInt(process.env.PORT ?? '8787', 10);
  const host = process.env.HOST ?? '0.0.0.0';
  const instance = createOpenBandServer();

  instance.server.listen(port, host, () => {
    console.log(`openband-server listening on http://${host}:${port}`);
  });

  let shuttingDown = false;
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      instance.close().then(
        () => process.exit(0),
        error => {
          console.error('openband-server shutdown error:', error.message);
          process.exit(1);
        }
      );
    });
  }
}
