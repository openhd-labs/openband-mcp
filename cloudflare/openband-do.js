import {fixedZone, zoneInfo} from '../shared/timezone.js';
import { DurableObject } from 'cloudflare:workers';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { wrapDurableObjectSql } from '../shared/sqlite-adapter.js';
import { openCacheFromDb } from '../shared/cache-core.js';
import {
  MEMORY_ALL_KEYS,
  MEMORY_EVENT_KEYS,
  MEMORY_KINDS,
  MEMORY_MODES,
  SENSITIVE_MEMORY_KEYS,
  healthMemoryTablePrefix,
  openHealthMemoryFromDb,
  parseMemoryLogPayload
} from '../shared/health-memory-core.js';
import {
  createMemoryAccountsCore,
  hostedMemory
} from '../shared/memory-accounts.js';
import { createOAuthCore, oauthCorsHeaders } from '../server/oauth-core.js';
import { DEFAULT_SUBJECT_ID, WEARABLE_KINDS, syncBatchSchema } from '../shared/schema.js';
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
import {
  DEFAULT_SECURITY_HEADERS,
  MAX_SYNC_BODY_BYTES,
  clampInt,
  extractBearerToken,
  extractWebSocketToken,
  jsonResponse,
  parseBoolParam,
  parseIntParam,
  parseOptionalDayParam,
  readJsonBody,
  timingSafeTokenEqual,
  withExtraHeaders
} from './auth.js';

const BRIDGE_WS_TAG = 'bridge';
const DEFAULT_ON_DEMAND_TIMEOUT_MS = 12_000;
const DEFAULT_ON_DEMAND_COOLDOWN_MS = 120_000;
const VALID_SYNC_OUTCOMES = new Set([
  'synced',
  'no_new_data',
  'busy',
  'disconnected',
  'unbound',
  'bluetooth_unavailable',
  'error'
]);

export class OpenBandDurableObject extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);

    this.db = wrapDurableObjectSql(this.ctx.storage.sql, this.ctx.storage);
    /** @type {Map<string, { socketId: string, bridgeId: string | null, promise: Promise<object>, resolve: Function, timer: any, startedAt: number, bridgeKey: string, ingestedCount: number }>} */
    this.pendingByReqId = new Map();
    /** @type {Map<string, Promise<object>>} */
    this.inFlightByBridgeKey = new Map();

    this.updateChecks = env.OPENBAND_UPDATE_CHECK === 'true';
    this.ingestToken = String(env.OPENBAND_INGEST_TOKEN ?? '');
    this.readToken = String(env.OPENBAND_READ_TOKEN ?? '');
    this.defaultTimezone = fixedZone(env.OPENBAND_TIMEZONE);
    this.onDemandTimeoutMs = clampInt(
      env.OPENBAND_ON_DEMAND_SYNC_TIMEOUT_MS ?? env.OPENBAND_ON_DEMAND_TIMEOUT_MS,
      DEFAULT_ON_DEMAND_TIMEOUT_MS,
      500,
      30_000
    );
    this.onDemandCooldownMs = clampInt(
      env.OPENBAND_ON_DEMAND_SYNC_COOLDOWN_MS ?? env.OPENBAND_ON_DEMAND_COOLDOWN_MS,
      DEFAULT_ON_DEMAND_COOLDOWN_MS,
      0,
      3_600_000
    );

    this.cache = null;
    this.oauth = null;
    this.accounts = null;
    this.configError = null;

    // Auto-reply to plain "ping" frames without waking the Durable Object from hibernation.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));

    this.ctx.blockConcurrencyWhile(async () => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS bridge_sync_state (
          bridge_key TEXT PRIMARY KEY,
          last_fresh_at INTEGER NOT NULL
        );
      `);

      this.cache = openCacheFromDb(this.db, { path: 'durable-object:default' });

      if (env.OPENBAND_SEED_DEMO === 'true' && this.cache.isEmpty()) {
        seedDemo(this.cache, new Date(), { timezone: this.defaultTimezone ?? undefined });
      }

      if (!this.ingestToken || !this.readToken) {
        this.configError = 'OPENBAND_INGEST_TOKEN and OPENBAND_READ_TOKEN must both be configured.';
        return;
      }
      if (timingSafeTokenEqual(this.ingestToken, this.readToken)) {
        this.configError = 'OPENBAND_INGEST_TOKEN and OPENBAND_READ_TOKEN must be distinct tokens.';
        return;
      }

      try {
        const scopedAccounts = createMemoryAccountsCore(env.OPENBAND_MEMORY_ACCOUNTS ?? '[]', {
          defaultTimezone: this.defaultTimezone,
          equal: timingSafeTokenEqual,
          reserved: [
            this.readToken,
            this.ingestToken,
            env.OPENBAND_OAUTH_PASSCODE,
            env.OPENBAND_OAUTH_SECRET
          ],
          openStore: ({ subject, timezone }) => ({
            memory: openHealthMemoryFromDb(this.db, {
              timezone,
              location: 'server',
              tablePrefix: healthMemoryTablePrefix(subject),
              ownsDb: false
            }),
            cache: openCacheFromDb(this.db, {
              subjectId: subject,
              path: `durable-object:${subject}`,
              ownsDb: false
            })
          })
        });

        this.accounts = hostedMemory(scopedAccounts, {
          enabled: env.OPENBAND_MEMORY_ENABLED,
          bearerRole: env.OPENBAND_MEMORY_ROLE,
          passcode: env.OPENBAND_OAUTH_PASSCODE,
          readToken: this.readToken, ingestToken: this.ingestToken, equal: timingSafeTokenEqual,
          openPersonal: () => ({
            cache: this.cache, timezone: this.defaultTimezone,
            memory: openHealthMemoryFromDb(this.db, {
              timezone: () => zoneInfo(this.cache, null, this.defaultTimezone).timezone, location: 'server', tablePrefix: 'personal_', ownsDb: false
            })
          }),
          subject: String(env.OPENBAND_OAUTH_MEMORY_SUBJECT ?? ''),
          role: String(env.OPENBAND_OAUTH_MEMORY_ROLE ?? '')
        });

        this.oauth = createOAuthCore({
          readToken: this.readToken,
          oauthPasscode: String(env.OPENBAND_OAUTH_PASSCODE ?? ''),
          oauthSecret: String(env.OPENBAND_OAUTH_SECRET ?? ''),
          publicUrl: String(env.OPENBAND_PUBLIC_URL ?? ''),
          db: this.db,
          memoryGrant: this.accounts.oauthGrant
        });
      } catch (error) {
        this.configError = error instanceof Error ? error.message : 'Invalid server configuration.';
      }
    });
  }

  // --- Auth helpers ---

  authorizeToken(token, requiredRole) {
    if (!token) {
      return { ok: false, status: 401, error: 'Unauthorized: missing or malformed Bearer token.' };
    }
    const isIngest = timingSafeTokenEqual(token, this.ingestToken);
    const isRead = timingSafeTokenEqual(token, this.readToken);

    if (requiredRole === 'ingest') {
      if (isIngest) return { ok: true, role: 'ingest' };
      if (isRead || this.oauth.verifyAccessToken(token)) {
        return { ok: false, status: 403, error: 'Forbidden: read token cannot access write endpoint.' };
      }
      return { ok: false, status: 401, error: 'Unauthorized: invalid Bearer token.' };
    }

    if (isRead) return { ok: true, role: 'read', authMethod: 'static_bearer' };
    if (this.oauth.verifyAccessToken(token)) return { ok: true, role: 'read', authMethod: 'oauth21' };
    if (isIngest) return { ok: false, status: 403, error: 'Forbidden: ingest token cannot access read endpoint.' };
    return { ok: false, status: 401, error: 'Unauthorized: invalid Bearer token.' };
  }

  authorizeRequest(request, requiredRole) {
    const token = extractBearerToken(request.headers.get('authorization'));
    return this.authorizeToken(token, requiredRole);
  }

  resolveMemoryAccess(request) {
    const token = extractBearerToken(request.headers.get('authorization'));
    if (!token) {
      return { ok: false, status: 401, error: 'Unauthorized: missing or malformed Bearer token.' };
    }
    const direct = this.accounts.resolve(token, false);
    if (direct) {
      return { ok: true, account: { ...direct, authMethod: 'memory_token' } };
    }
    const oauthPayload = this.oauth.verifyAccessToken(token);
    if (oauthPayload) {
      const liveGrant = this.oauth.resolveOAuthMemoryGrant(oauthPayload);
      if (liveGrant) {
        const subjectAccount = this.accounts.resolveSubject(liveGrant.subject, liveGrant.role);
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
    if (timingSafeTokenEqual(token, this.readToken) || timingSafeTokenEqual(token, this.ingestToken)) {
      return {
        ok: false,
        status: 403,
        error: 'Forbidden: Health Memory requires a memory account credential or enabled OAuth memory opt-in.'
      };
    }
    return { ok: false, status: 401, error: 'Unauthorized: invalid Bearer token.' };
  }

  // --- Durable Object WebSocket Hibernation bridge hub ---

  readAttachment(ws) {
    try {
      const data = ws.deserializeAttachment();
      if (data && typeof data === 'object') return data;
    } catch {
      // Ignore attachment read failure on closing socket.
    }
    return {
      id: '',
      bridgeId: null,
      appVersion: null,
      deviceName: null,
      connectedAt: new Date().toISOString(),
      lastSeenAt: 0
    };
  }

  writeAttachment(ws, meta) {
    try {
      ws.serializeAttachment(meta);
    } catch {
      // Ignore attachment write failure on closing socket.
    }
  }

  sendWsJson(ws, payload) {
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  getBridgeSockets() {
    const sockets = this.ctx.getWebSockets(BRIDGE_WS_TAG);
    const active = [];
    for (const ws of sockets) {
      // readyState 1 = OPEN (some test harnesses may leave it undefined -> treat as open)
      if (typeof ws.readyState === 'number' && ws.readyState !== 1) continue;
      active.push({ ws, meta: this.readAttachment(ws) });
    }
    return active;
  }

  pickBridgeSocket(requestedBridge = null) {
    let chosen = null;
    for (const entry of this.getBridgeSockets()) {
      if (requestedBridge && entry.meta.bridgeId !== requestedBridge) continue;
      if (!chosen || (entry.meta.lastSeenAt ?? 0) > (chosen.meta.lastSeenAt ?? 0)) {
        chosen = entry;
      }
    }
    return chosen;
  }

  isBridgeOnline(requestedBridge = null) {
    return this.pickBridgeSocket(requestedBridge) !== null;
  }

  bridgeStatusSummary() {
    const bridges = this.getBridgeSockets().map(({ meta }) => ({
      bridge: meta.bridgeId ?? null,
      app_version: meta.appVersion ?? null,
      ...(meta.deviceName ? { device_name: meta.deviceName } : {}),
      connected_at: meta.connectedAt ?? null,
      last_seen_at: meta.lastSeenAt ? new Date(meta.lastSeenAt).toISOString() : null
    }));
    return {
      connected_count: bridges.length,
      timeout_ms: this.onDemandTimeoutMs,
      cooldown_ms: this.onDemandCooldownMs,
      bridges
    };
  }

  getPersistedFreshAt(bridgeKey) {
    if (!bridgeKey) return 0;
    try {
      const row = this.db
        .prepare('SELECT last_fresh_at FROM bridge_sync_state WHERE bridge_key = ?')
        .get(bridgeKey);
      return typeof row?.last_fresh_at === 'number' ? row.last_fresh_at : 0;
    } catch {
      return 0;
    }
  }

  setPersistedFreshAt(bridgeKey, timestampMs) {
    if (!bridgeKey) return;
    try {
      this.db
        .prepare(`
          INSERT INTO bridge_sync_state (bridge_key, last_fresh_at)
          VALUES (?, ?)
          ON CONFLICT(bridge_key) DO UPDATE SET last_fresh_at = MAX(bridge_sync_state.last_fresh_at, excluded.last_fresh_at)
        `)
        .run(bridgeKey, timestampMs);
    } catch {
      // Non-fatal cooldown persistence error.
    }
  }

  resolveLastFreshMillis(requestedBridge, bridgeKey) {
    let latest = Math.max(
      this.getPersistedFreshAt(bridgeKey),
      requestedBridge ? this.getPersistedFreshAt(requestedBridge) : 0
    );
    try {
      const status = this.cache.syncStatus(requestedBridge);
      if (status?.has_real_data && status?.synced_at) {
        const parsed = Date.parse(status.synced_at);
        if (Number.isFinite(parsed) && parsed > latest) {
          latest = parsed;
        }
      }
    } catch {
      // Ignore cache inspection failure.
    }
    return latest;
  }

  markIngested(bridgeId, accepted = 0) {
    if (!bridgeId) return;
    const now = Date.now();
    this.setPersistedFreshAt(bridgeId, now);
    for (const pending of this.pendingByReqId.values()) {
      if (pending.bridgeId === bridgeId || pending.bridgeKey === bridgeId || pending.bridgeKey === '__default__') {
        pending.ingestedCount += accepted;
      }
    }
  }

  settlePending(reqId, result) {
    const pending = this.pendingByReqId.get(reqId);
    if (!pending) return;
    this.pendingByReqId.delete(reqId);
    clearTimeout(pending.timer);
    if (this.inFlightByBridgeKey.get(pending.bridgeKey) === pending.promise) {
      this.inFlightByBridgeKey.delete(pending.bridgeKey);
    }
    if (result.status === 'synced' || result.status === 'no_new_data') {
      const now = Date.now();
      this.setPersistedFreshAt(pending.bridgeKey, now);
      if (pending.bridgeId) {
        this.setPersistedFreshAt(pending.bridgeId, now);
      }
    }
    pending.resolve(result);
  }

  settlePendingForSocket(ws) {
    const meta = this.readAttachment(ws);
    for (const [reqId, pending] of this.pendingByReqId.entries()) {
      if (pending.socketId === meta.id) {
        if (pending.ingestedCount > 0) {
          this.settlePending(reqId, {
            status: 'synced',
            waited_ms: Date.now() - pending.startedAt,
            bridge: meta.bridgeId,
            pushed_records: pending.ingestedCount
          });
        } else {
          this.settlePending(reqId, {
            status: 'bridge_disconnected',
            waited_ms: Date.now() - pending.startedAt,
            bridge: meta.bridgeId
          });
        }
      }
    }
  }

  closeDuplicateBridgeSockets(bridgeId, excludeWs = null) {
    if (!bridgeId) return;
    for (const { ws, meta } of this.getBridgeSockets()) {
      if (ws === excludeWs) continue;
      if (meta.bridgeId === bridgeId) {
        this.settlePendingForSocket(ws);
        try {
          ws.close(1000, 'superseded');
        } catch {
          // Ignore close failure on dead socket.
        }
      }
    }
  }

  handleBridgeWebSocketUpgrade(request, url) {
    const token = extractWebSocketToken(request, url);
    const auth = this.authorizeToken(token, 'ingest');
    if (!auth.ok) {
      return jsonResponse(auth.status, { ok: false, error: auth.error });
    }

    const upgradeHeader = String(request.headers.get('upgrade') ?? '').toLowerCase();
    if (upgradeHeader !== 'websocket') {
      return jsonResponse(400, { ok: false, error: 'Invalid WebSocket upgrade headers.' });
    }

    const initialBridgeId = url.searchParams.get('bridge')?.trim()?.slice(0, 128) || null;
    if (initialBridgeId) {
      this.closeDuplicateBridgeSockets(initialBridgeId);
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server, [BRIDGE_WS_TAG]);
    const now = Date.now();
    this.writeAttachment(server, {
      id: crypto.randomUUID(),
      bridgeId: initialBridgeId,
      appVersion: null,
      deviceName: null,
      connectedAt: new Date(now).toISOString(),
      lastSeenAt: now
    });

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== 'string') return;
    const meta = this.readAttachment(ws);
    meta.lastSeenAt = Date.now();

    let msg;
    try {
      msg = JSON.parse(message);
    } catch {
      this.writeAttachment(ws, meta);
      return;
    }
    if (!msg || typeof msg !== 'object') {
      this.writeAttachment(ws, meta);
      return;
    }

    if (msg.type === 'hello') {
      const nextBridgeId = typeof msg.bridge === 'string' && msg.bridge.trim()
        ? msg.bridge.trim().slice(0, 128)
        : meta.bridgeId;
      if (nextBridgeId) {
        this.closeDuplicateBridgeSockets(nextBridgeId, ws);
        meta.bridgeId = nextBridgeId;
      }
      if (typeof msg.app_version === 'string') {
        meta.appVersion = msg.app_version.slice(0, 64);
      }
      const rawDevice = msg.device_name ?? msg.deviceName;
      if (typeof rawDevice === 'string' && rawDevice.trim()) {
        meta.deviceName = rawDevice.trim().slice(0, 128);
      }
      this.writeAttachment(ws, meta);
      this.sendWsJson(ws, {
        type: 'hello_ack',
        bridge: meta.bridgeId,
        server_time: new Date().toISOString(),
        heartbeat_sec: 30
      });
      return;
    }

    if (msg.type === 'ping') {
      this.writeAttachment(ws, meta);
      this.sendWsJson(ws, {
        type: 'pong',
        server_time: new Date().toISOString()
      });
      return;
    }

    if (msg.type === 'sync_done' && typeof msg.req_id === 'string') {
      this.writeAttachment(ws, meta);
      const pending = this.pendingByReqId.get(msg.req_id);
      if (!pending || pending.socketId !== meta.id) return;

      const rawOutcome = typeof msg.outcome === 'string' ? msg.outcome : 'error';
      const normalizedStatus = VALID_SYNC_OUTCOMES.has(rawOutcome) ? rawOutcome : 'error';
      const addedRecords = Number.isInteger(msg.added_records) ? msg.added_records : 0;
      const pushedRecords = Number.isInteger(msg.pushed_records)
        ? msg.pushed_records
        : pending.ingestedCount;
      const detail = typeof msg.message === 'string' && msg.message.trim()
        ? msg.message.trim().slice(0, 200)
        : undefined;

      this.settlePending(msg.req_id, {
        status: normalizedStatus,
        waited_ms: Date.now() - pending.startedAt,
        bridge: meta.bridgeId,
        added_records: addedRecords,
        pushed_records: pushedRecords,
        ...(detail ? { detail } : {})
      });
      return;
    }

    this.writeAttachment(ws, meta);
  }

  async webSocketClose(ws, code) {
    this.settlePendingForSocket(ws);
    try {
      ws.close(code || 1000, 'closed');
    } catch {
      // Ignore already-closed WebSocket.
    }
  }

  async webSocketError(ws) {
    this.settlePendingForSocket(ws);
    try {
      ws.close(1011, 'error');
    } catch {
      // Ignore already-closed WebSocket.
    }
  }

  async requestSync({ bridge = null, reason = 'mcp_read', force = false } = {}) {
    const picked = this.pickBridgeSocket(bridge);
    if (!picked) {
      return {
        status: 'bridge_offline',
        waited_ms: 0
      };
    }

    const { ws, meta } = picked;
    const bridgeKey = meta.bridgeId || bridge || '__default__';

    const existing = this.inFlightByBridgeKey.get(bridgeKey);
    if (existing) {
      return existing;
    }

    if (!force && this.onDemandCooldownMs > 0) {
      const lastFresh = this.resolveLastFreshMillis(bridge ?? meta.bridgeId, bridgeKey);
      const ageMs = Date.now() - lastFresh;
      if (lastFresh > 0 && ageMs >= 0 && ageMs < this.onDemandCooldownMs) {
        return {
          status: 'fresh_cache',
          waited_ms: 0,
          bridge: meta.bridgeId,
          cache_age_sec: Math.round(ageMs / 1000)
        };
      }
    }

    const reqId = `sync_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
    const startedAt = Date.now();

    let resolveFn;
    const promise = new Promise(resolve => {
      resolveFn = resolve;
    });

    const timer = setTimeout(() => {
      const pending = this.pendingByReqId.get(reqId);
      if (pending && pending.ingestedCount > 0) {
        this.settlePending(reqId, {
          status: 'synced',
          waited_ms: Date.now() - startedAt,
          bridge: meta.bridgeId,
          pushed_records: pending.ingestedCount
        });
      } else {
        this.settlePending(reqId, {
          status: 'timeout_using_cache',
          waited_ms: Date.now() - startedAt,
          bridge: meta.bridgeId
        });
      }
    }, this.onDemandTimeoutMs);

    this.pendingByReqId.set(reqId, {
      socketId: meta.id,
      bridgeId: meta.bridgeId,
      promise,
      resolve: resolveFn,
      timer,
      startedAt,
      bridgeKey,
      ingestedCount: 0
    });
    this.inFlightByBridgeKey.set(bridgeKey, promise);

    const sent = this.sendWsJson(ws, {
      type: 'sync_now',
      req_id: reqId,
      reason,
      timeout_ms: this.onDemandTimeoutMs
    });

    if (!sent) {
      this.settlePending(reqId, {
        status: 'bridge_disconnected',
        waited_ms: Date.now() - startedAt,
        bridge: meta.bridgeId
      });
    }

    return promise;
  }

  // --- Metadata, Adapter & MCP ---

  buildMeta(requestedBridge = null, onDemandResult = null, store = this.cache) {
    const status = store.syncStatus(requestedBridge);
    const isPrimaryStore = store === this.cache;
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
      ...(isPrimaryStore ? { bridge_online: this.isBridgeOnline(requestedBridge) } : {}),
      ...(isPrimaryStore && onDemandResult ? { on_demand_sync: onDemandResult } : {}),
      next_step: syncState === 'empty'
        ? 'Configure the OpenBand APP to sync data to this server.'
        : null
    };
  }

  buildAdapter(requestedBridge = null, account = null) {
    const store = account?.cache ?? this.cache;
    const isPrimaryStore = store === this.cache;
    return createCacheAdapter({
      cache: store,
      bridge: requestedBridge,
      timezone: account?.timezone ?? this.defaultTimezone,
      // Strictly scope on-demand sync to the primary default store.
      refresh: isPrimaryStore
        ? () => this.requestSync({ bridge: requestedBridge, reason: 'mcp_tool' })
        : null,
      meta: (syncResult, activeBridge) =>
        this.buildMeta(activeBridge, isPrimaryStore ? syncResult : null, store)
    });
  }

  async handleMcpRequest(request, requestedBridge, account) {
    if (request.method === 'DELETE') {
      return new Response(null, {
        status: 204,
        headers: {
          ...oauthCorsHeaders(),
          ...DEFAULT_SECURITY_HEADERS
        }
      });
    }

    if (request.method !== 'POST') {
      return jsonResponse(
        405,
        {
          jsonrpc: '2.0',
          error: {
            code: -32000,
            message: 'Method Not Allowed: stateless Streamable HTTP MCP endpoint accepts POST.'
          },
          id: null
        },
        {
          ...oauthCorsHeaders(),
          Allow: 'POST, DELETE'
        }
      );
    }

    const mcpServer = createOpenBandMcpServer(this.buildAdapter(requestedBridge, account), {
      memory: account?.memory,
      memoryReadOnly: account?.role === 'read',
      name: 'openband-server',
      updates: { healthMemory: this.accounts.status(account), deployment:'cloudflare', automatic:this.updateChecks }
    });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    });

    try {
      await mcpServer.connect(transport);
      const response = await transport.handleRequest(request);
      return withExtraHeaders(response, {
        ...oauthCorsHeaders(),
        ...DEFAULT_SECURITY_HEADERS
      });
    } finally {
      this.ctx.waitUntil(
        Promise.allSettled([transport.close(), mcpServer.close()])
      );
    }
  }

  // --- Main Durable Object HTTP router ---

  async fetch(request) {
    try {
      return await this.routeRequest(request);
    } catch (error) {
      const status = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      const message = status >= 500 ? 'Internal server error.' : error.message;
      if (status >= 500) {
        console.error(JSON.stringify({
          message: 'openband DO error',
          error: error instanceof Error ? error.message : String(error)
        }));
      }
      return jsonResponse(status, { ok: false, error: message });
    }
  }

  async routeRequest(request) {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const requestedBridge = url.searchParams.get('bridge') || null;

    if (this.configError) {
      console.error(JSON.stringify({ message: 'configuration error', error: this.configError }));
      return jsonResponse(500, { ok: false, error: 'Server configuration error.' });
    }

    // OAuth 2.1 discovery, registration, authorization, and token exchange.
    const oauthResponse = await this.oauth.handleFetchRequest(request, url);
    if (oauthResponse) {
      return oauthResponse;
    }

    // WebSocket Hibernation bridge endpoint.
    if (pathname === '/api/v1/bridge/ws') {
      return this.handleBridgeWebSocketUpgrade(request, url);
    }

    // Write-only sync ingestion endpoint.
    if (pathname === '/api/v1/sync') {
      if (request.method !== 'POST') {
        return jsonResponse(405, { ok: false, error: 'Method not allowed.' }, { Allow: 'POST' });
      }
      const auth = this.authorizeRequest(request, 'ingest');
      if (!auth.ok) {
        return jsonResponse(auth.status, { ok: false, error: auth.error });
      }
      const body = await readJsonBody(request, MAX_SYNC_BODY_BYTES);
      if (body !== null && typeof body === 'object' && 'dry_run' in body && typeof body.dry_run !== 'boolean') {
        return jsonResponse(400, {
          ok: false,
          error: 'Invalid sync batch payload.',
          issues: [{ path: 'dry_run', message: 'Expected boolean.' }]
        });
      }
      const dryRun = body?.dry_run === true;
      const parsed = syncBatchSchema.safeParse(body);
      if (!parsed.success) {
        return jsonResponse(400, {
          ok: false,
          error: 'Invalid sync batch payload.',
          issues: parsed.error.issues.slice(0, 12).map(issue => ({
            path: issue.path.join('.'),
            message: issue.message
          }))
        });
      }
      const batch = parsed.data;
      if (dryRun) {
        return jsonResponse(200, {
          ok: true,
          dry_run: true,
          bridge: batch.bridge,
          accepted: 0,
          cursor: batch.cursor
        });
      }
      const result = this.cache.ingest(batch.bridge, batch, new Date().toISOString(), {
        subjectId: batch.subject_id
      });
      if (result.subject_id === DEFAULT_SUBJECT_ID) {
        this.markIngested(result.bridge, result.accepted);
      }
      return jsonResponse(200, {
        ok: true,
        bridge: result.bridge,
        accepted: result.accepted,
        cursor: result.cursor,
        synced_at: result.synced_at
      });
    }

    // Per-subject Health Memory sync endpoint.
    if (pathname === '/api/v1/memory-sync') {
      const account = this.accounts.resolve(extractBearerToken(request.headers.get('authorization')), true);
      if (!account || url.searchParams.get('subject') !== account.subject) {
        return jsonResponse(401, { error: 'Memory sync requires matching account credentials.' });
      }
      if (request.method === 'GET') {
        return jsonResponse(200, {
          subject: account.subject,
          records: account.memory.sync.snapshot()
        });
      }
      if (request.method === 'POST') {
        const rows = await readJsonBody(request, MAX_SYNC_BODY_BYTES);
        const result = account.memory.sync.merge(rows);
        return jsonResponse(200, { subject: account.subject, ...result });
      }
      return jsonResponse(405, { error: 'Expected GET or POST.' }, { Allow: 'GET, POST' });
    }

    // Streamable HTTP MCP endpoint.
    if (pathname === '/mcp') {
      if (request.method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: { ...oauthCorsHeaders(), ...DEFAULT_SECURITY_HEADERS }
        });
      }
      const token = extractBearerToken(request.headers.get('authorization'));
      let account = this.accounts.resolve(token, false);
      if (!account && token) {
        const oauthPayload = this.oauth.verifyAccessToken(token);
        if (oauthPayload) {
          const liveGrant = this.oauth.resolveOAuthMemoryGrant(oauthPayload);
          if (liveGrant) {
            account = this.accounts.resolveSubject(liveGrant.subject, liveGrant.role);
          }
        }
      }
      if (account && ((!account.personal && requestedBridge) || url.searchParams.has('subject_id'))) {
        return jsonResponse(
          403,
          { ok: false, error: 'Account scope cannot be changed.' },
          oauthCorsHeaders()
        );
      }
      const auth = account ? { ok: true } : this.authorizeRequest(request, 'read');
      if (!auth.ok) {
        const extraHeaders = {
          ...oauthCorsHeaders(),
          ...(auth.status === 401
            ? { 'WWW-Authenticate': this.oauth.buildWwwAuthenticateHeader(request) }
            : {})
        };
        return jsonResponse(auth.status, { ok: false, error: auth.error }, extraHeaders);
      }
      return await this.handleMcpRequest(request, requestedBridge, account);
    }

    // Event-vs-physiology cohort comparison endpoint (requires memory credentials or enabled OAuth memory opt-in).
    if (pathname === '/api/v1/compare') {
      if (request.method !== 'GET') {
        return jsonResponse(405, { ok: false, error: 'Method not allowed.' }, { Allow: 'GET' });
      }
      const memAuth = this.resolveMemoryAccess(request);
      if (!memAuth.ok) {
        return jsonResponse(memAuth.status, { ok: false, error: memAuth.error });
      }
      if (requestedBridge || url.searchParams.has('subject_id')) {
        return jsonResponse(403, { ok: false, error: 'Account scope cannot be changed.' });
      }
      const eventKey = url.searchParams.get('event') ?? url.searchParams.get('event_key') ?? '';
      if (!eventKey || !MEMORY_EVENT_KEYS.includes(eventKey)) {
        return jsonResponse(400, {
          ok: false,
          error: `Query parameter "event" must be one of: ${MEMORY_EVENT_KEYS.join(', ')}.`
        });
      }
      const includeSensitive = parseBoolParam(url.searchParams.get('include_sensitive'), false);
      if (memAuth.account.role === 'read' && (includeSensitive || SENSITIVE_MEMORY_KEYS.has(eventKey))) {
        return jsonResponse(403, { ok: false, error: 'This role only permits current non-sensitive records.' });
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
        memAuth.account.timezone ?? this.defaultTimezone
      );
      return jsonResponse(200, {
        ...compareEventImpact(memAuth.account.cache, memAuth.account.memory, {
          eventKey,
          endDay,
          days,
          includeAllBridges,
          includeSensitive
        }),
        ...this.buildMeta(null, null, memAuth.account.cache)
      });
    }

    // Remote REST endpoints for Health Memory CLI.
    if (pathname.startsWith('/api/v1/memory/')) {
      const memAuth = this.resolveMemoryAccess(request);
      if (!memAuth.ok) {
        return jsonResponse(memAuth.status, { ok: false, error: memAuth.error });
      }
      const { account } = memAuth;

      if (pathname === '/api/v1/memory/context') {
        if (request.method !== 'GET') {
          return jsonResponse(405, { ok: false, error: 'Method not allowed.' }, { Allow: 'GET' });
        }
        const statusOnly = parseBoolParam(url.searchParams.get('status_only'), false);
        const includeSensitive = parseBoolParam(url.searchParams.get('include_sensitive'), false);
        if (account.role === 'read' && includeSensitive) {
          return jsonResponse(403, { ok: false, error: 'This role only permits current non-sensitive records.' });
        }
        if (statusOnly) {
          return jsonResponse(200, account.memory.statusInfo());
        }
        const date = parseOptionalDayParam(url.searchParams.get('date'), 'date');
        const days = parseIntParam(url.searchParams.get('days'), 3, 1, 90, 'days');
        return jsonResponse(200, account.memory.context({
          ...(date ? { date } : {}),
          days,
          include_sensitive: includeSensitive
        }));
      }

      if (pathname === '/api/v1/memory/profile') {
        if (request.method !== 'GET') {
          return jsonResponse(405, { ok: false, error: 'Method not allowed.' }, { Allow: 'GET' });
        }
        const includeSensitive = parseBoolParam(url.searchParams.get('include_sensitive'), false);
        if (account.role === 'read' && includeSensitive) {
          return jsonResponse(403, { ok: false, error: 'This role only permits current non-sensitive records.' });
        }
        const date = parseOptionalDayParam(url.searchParams.get('date'), 'date')
          ?? account.memory.statusInfo().local_today;
        return jsonResponse(200, {
          mode: account.memory.mode(),
          profile: account.memory.profile(date, includeSensitive)
        });
      }

      if (pathname === '/api/v1/memory/query') {
        if (request.method !== 'GET') {
          return jsonResponse(405, { ok: false, error: 'Method not allowed.' }, { Allow: 'GET' });
        }
        const includeSensitive = parseBoolParam(url.searchParams.get('include_sensitive'), false);
        const includeRevisions = parseBoolParam(url.searchParams.get('include_revisions'), false);
        if (account.role === 'read' && (includeSensitive || includeRevisions)) {
          return jsonResponse(403, { ok: false, error: 'This role only permits current non-sensitive records.' });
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
          return jsonResponse(400, { ok: false, error: `Query parameter "kind" must be one of: ${MEMORY_KINDS.join(', ')}.` });
        }
        const key = url.searchParams.get('key') || null;
        if (key && !MEMORY_ALL_KEYS.includes(key)) {
          return jsonResponse(400, { ok: false, error: `Invalid memory key "${key}".` });
        }
        const offset = parseIntParam(url.searchParams.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER, 'offset');
        const limit = parseIntParam(url.searchParams.get('limit'), 50, 1, 100, 'limit');
        try {
          return jsonResponse(200, account.memory.query({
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
          return jsonResponse(400, { ok: false, error: error.message });
        }
      }

      if (pathname === '/api/v1/memory/settings') {
        if (request.method !== 'POST') {
          return jsonResponse(405, { ok: false, error: 'Method not allowed.' }, { Allow: 'POST' });
        }
        if (account.role !== 'write') {
          return jsonResponse(403, { ok: false, error: 'Forbidden: memory write role required.' });
        }
        const body = await readJsonBody(request, MAX_SYNC_BODY_BYTES);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return jsonResponse(400, { ok: false, error: 'Request body must be a JSON object.' });
        }
        if (body.mode === undefined) {
          return jsonResponse(200, account.memory.statusInfo());
        }
        if (typeof body.mode !== 'string' || !MEMORY_MODES.includes(body.mode)) {
          return jsonResponse(400, { ok: false, error: `Invalid mode. Expected one of: ${MEMORY_MODES.join(', ')}.` });
        }
        try {
          return jsonResponse(200, account.memory.configure(body.mode, body.confirmed === true));
        } catch (error) {
          return jsonResponse(400, { ok: false, error: error.message });
        }
      }

      if (pathname === '/api/v1/memory/log') {
        if (request.method !== 'POST') {
          return jsonResponse(405, { ok: false, error: 'Method not allowed.' }, { Allow: 'POST' });
        }
        if (account.role !== 'write') {
          return jsonResponse(403, { ok: false, error: 'Forbidden: memory write role required.' });
        }
        const body = await readJsonBody(request, MAX_SYNC_BODY_BYTES);
        const { kind, entries, confirmed } = parseMemoryLogPayload(body);
        try {
          return jsonResponse(200, account.memory.save(kind, { entries, confirmed }));
        } catch (error) {
          const status = /paused/i.test(error.message) ? 409 : 400;
          return jsonResponse(status, { ok: false, error: error.message });
        }
      }

      return jsonResponse(404, { ok: false, error: 'Not found.' });
    }

    // Read-only REST API endpoints.
    if (pathname.startsWith('/api/v1/')) {
      const auth = this.authorizeRequest(request, 'read');
      if (!auth.ok) {
        return jsonResponse(auth.status, { ok: false, error: auth.error });
      }
      if (request.method !== 'GET') {
        return jsonResponse(405, { ok: false, error: 'Method not allowed.' }, { Allow: 'GET' });
      }

      if (pathname === '/api/v1/status') {
        const status = this.cache.syncStatus(requestedBridge);
        const meta = this.buildMeta(requestedBridge);
        return jsonResponse(200, {
          ok: true,
          service: 'openband-server',
          runtime: 'cloudflare-workers',
          ...meta,
          subject_id: status.subject_id,
          cursor: status.cursor,
          timezone: status.timezone,
          has_real_data: status.has_real_data,
          bridges: status.bridges,
          bridge_realtime: this.bridgeStatusSummary()
        });
      }

      const rawRefresh = url.searchParams.has('refresh')
        ? url.searchParams.get('refresh')
        : url.searchParams.get('on_demand');
      const allowRefresh = parseBoolParam(rawRefresh, true);
      const forceRefresh = parseBoolParam(url.searchParams.get('force_refresh'), false);
      const onDemand = allowRefresh
        ? await this.requestSync({
          bridge: requestedBridge,
          reason: `rest:${pathname}`,
          force: forceRefresh
        })
        : { status: 'skipped', waited_ms: 0 };

      if (pathname === '/api/v1/summary') {
        const requestedDate = parseOptionalDayParam(url.searchParams.get('date'), 'date');
        const day = requestedDate ?? resolveDefaultDay(this.cache, requestedBridge, 'sleep', this.defaultTimezone);
        return jsonResponse(200, {
          ...dailySummary(this.cache, requestedBridge, day),
          ...this.buildMeta(requestedBridge, onDemand)
        });
      }

      if (pathname === '/api/v1/brief') {
        const requestedDate = parseOptionalDayParam(url.searchParams.get('date'), 'date');
        const daysParam = url.searchParams.get('baseline_days') ?? url.searchParams.get('days');
        const baselineDays = parseIntParam(daysParam, 30, 1, 90, 'baseline_days');
        const includeAllBridges = parseBoolParam(url.searchParams.get('include_all_bridges'), false);
        const day = requestedDate ?? resolveDefaultDay(this.cache, requestedBridge, 'sleep', this.defaultTimezone);
        return jsonResponse(200, {
          ...morningBrief(this.cache, requestedBridge, day, baselineDays, { includeAllBridges, timezone: this.defaultTimezone }),
          ...this.buildMeta(requestedBridge, onDemand)
        });
      }

      if (pathname === '/api/v1/recovery-baseline' || pathname === '/api/v1/personal-baseline') {
        const calculate = pathname === '/api/v1/personal-baseline' ? personalBaseline : recoveryBaseline;
        const requestedDate = parseOptionalDayParam(url.searchParams.get('date'), 'date');
        const daysParam = url.searchParams.get('baseline_days') ?? url.searchParams.get('days');
        const baselineDays = parseIntParam(daysParam, 30, 1, 90, 'baseline_days');
        const includeAllBridges = parseBoolParam(url.searchParams.get('include_all_bridges'), false);
        const day = requestedDate ?? resolveDefaultDay(this.cache, requestedBridge, 'sleep', this.defaultTimezone);
        return jsonResponse(200, {
          ...calculate(this.cache, requestedBridge, day, baselineDays, { includeAllBridges, timezone: this.defaultTimezone }),
          ...this.buildMeta(requestedBridge, onDemand)
        });
      }

      if (pathname === '/api/v1/sleep') {
        const requestedDate = parseOptionalDayParam(url.searchParams.get('date'), 'date');
        const daysParam = url.searchParams.get('baseline_days') ?? url.searchParams.get('days');
        const baselineDays = parseIntParam(daysParam, 30, 1, 90, 'baseline_days');
        const includeAllBridges = parseBoolParam(url.searchParams.get('include_all_bridges'), false);
        const day = requestedDate ?? resolveDefaultDay(this.cache, requestedBridge, 'sleep', this.defaultTimezone);
        return jsonResponse(200, {
          ...sleepSummary(this.cache, requestedBridge, day, baselineDays, { includeAllBridges }),
          ...this.buildMeta(requestedBridge, onDemand)
        });
      }

      if (pathname === '/api/v1/trend' || pathname === '/api/v1/health-trend') {
        const requestedEnd = parseOptionalDayParam(
          url.searchParams.get('end_date') ?? url.searchParams.get('date'),
          'end_date'
        );
        const days = parseIntParam(url.searchParams.get('days'), 7, 1, 90, 'days');
        const includeAllBridges = parseBoolParam(url.searchParams.get('include_all_bridges'), false);
        const endDay = requestedEnd ?? resolveDefaultDay(this.cache, requestedBridge, 'sleep', this.defaultTimezone);
        return jsonResponse(200, {
          ...healthTrend(this.cache, requestedBridge, endDay, days, { includeAllBridges }),
          ...this.buildMeta(requestedBridge, onDemand)
        });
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
          const day = requestedDate ?? resolveDefaultDay(this.cache, requestedBridge, 'heart_rate', this.defaultTimezone);
          return jsonResponse(200, {
            ...heartRateSamples(this.cache, requestedBridge, day, { timezone: this.defaultTimezone, startTime, endTime, summaryOnly }),
            ...this.buildMeta(requestedBridge, onDemand)
          });
        }
        const requestedEnd = parseOptionalDayParam(
          url.searchParams.get('end_date') ?? url.searchParams.get('date'),
          'end_date'
        );
        const days = parseIntParam(url.searchParams.get('days'), 7, 1, 90, 'days');
        const endDay = requestedEnd ?? resolveDefaultDay(this.cache, requestedBridge, 'heart_rate', this.defaultTimezone);
        return jsonResponse(200, {
          ...heartRateTrend(this.cache, requestedBridge, endDay, days),
          ...this.buildMeta(requestedBridge, onDemand)
        });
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
        const endDay = requestedEnd ?? resolveDefaultDay(this.cache, requestedBridge, 'workout', this.defaultTimezone);
        return jsonResponse(200, {
          ...workoutSessions(this.cache, requestedBridge, endDay, days, { includeMinutes, limit, maxHr }),
          ...this.buildMeta(requestedBridge, onDemand)
        });
      }

      if (pathname === '/api/v1/catalog') {
        const requestedDate = parseOptionalDayParam(url.searchParams.get('date'), 'date');
        const day = requestedDate ?? resolveDefaultDay(this.cache, requestedBridge, 'device_capabilities', this.defaultTimezone);
        return jsonResponse(200, {
          ...wearableCatalog(this.cache, requestedBridge, day),
          ...this.buildMeta(requestedBridge, onDemand)
        });
      }

      if (pathname === '/api/v1/records') {
        const kind = url.searchParams.get('kind');
        if (!kind || !WEARABLE_KINDS.includes(kind)) {
          return jsonResponse(400, {
            ok: false,
            error: `Query parameter "kind" must be one of: ${WEARABLE_KINDS.join(', ')}.`
          });
        }
        const requestedDate = parseOptionalDayParam(url.searchParams.get('date'), 'date');
        const offset = parseIntParam(url.searchParams.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER, 'offset');
        const limit = parseIntParam(url.searchParams.get('limit'), 48, 1, 128, 'limit');
        const startTime = url.searchParams.get('start_time')?.trim() || undefined;
        const endTime = url.searchParams.get('end_time')?.trim() || undefined;
        const summaryOnly = parseBoolParam(url.searchParams.get('summary_only'), false);
        const day = requestedDate ?? resolveDefaultDay(this.cache, requestedBridge, kind, this.defaultTimezone);
        return jsonResponse(200, {
          ...wearableRecords(this.cache, requestedBridge, kind, day, {
            offset,
            limit,
            timezone: this.defaultTimezone, startTime,
            endTime,
            summaryOnly
          }),
          ...this.buildMeta(requestedBridge, onDemand)
        });
      }
    }

    return jsonResponse(404, { ok: false, error: 'Not found.' });
  }
}
