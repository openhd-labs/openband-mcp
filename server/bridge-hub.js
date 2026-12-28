import { createHash, randomBytes } from 'node:crypto';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 64 * 1024;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_STALE_CONNECTION_MS = 95_000;
const DEFAULT_ON_DEMAND_TIMEOUT_MS = 12_000;
const DEFAULT_ON_DEMAND_COOLDOWN_MS = 120_000;

function clampInt(value, fallback, min, max) {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(parsed)));
}

function writeHttpRejection(socket, status, statusText, bodyObj) {
  const body = JSON.stringify(bodyObj);
  try {
    socket.write(
      `HTTP/1.1 ${status} ${statusText}\r\n` +
      'Content-Type: application/json; charset=utf-8\r\n' +
      'Connection: close\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      '\r\n' +
      body
    );
  } catch {
    // Ignore socket write errors on teardown.
  }
  socket.destroy();
}

export function encodeWsFrame(opcode, payload = Buffer.alloc(0)) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, data]);
}

function createFrameDecoder({ onText, onPing, onPong, onClose, onProtocolError }) {
  let buffer = Buffer.alloc(0);
  let fragmentedChunks = null;

  return function push(chunk) {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;

    while (buffer.length >= 2) {
      const b0 = buffer[0];
      const b1 = buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buffer.length < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return;
        const bigLen = buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_FRAME_BYTES)) {
          onProtocolError('Frame too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_FRAME_BYTES) {
        onProtocolError('Frame too large');
        return;
      }

      const maskLen = masked ? 4 : 0;
      const totalLen = offset + maskLen + payloadLen;
      if (buffer.length < totalLen) return;

      let payload = buffer.subarray(offset + maskLen, totalLen);
      if (masked) {
        const maskKey = buffer.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i += 1) {
          unmasked[i] = payload[i] ^ maskKey[i & 3];
        }
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }
      buffer = buffer.subarray(totalLen);

      if (opcode === 0x8) {
        onClose(payload);
        return;
      }
      if (opcode === 0x9) {
        onPing(payload);
        continue;
      }
      if (opcode === 0xA) {
        onPong(payload);
        continue;
      }

      if (opcode === 0x1) {
        if (fin) {
          fragmentedChunks = null;
          onText(payload.toString('utf8'));
        } else {
          fragmentedChunks = [payload];
        }
        continue;
      }

      if (opcode === 0x0 && fragmentedChunks) {
        fragmentedChunks.push(payload);
        const accumulated = fragmentedChunks.reduce((sum, part) => sum + part.length, 0);
        if (accumulated > MAX_FRAME_BYTES) {
          fragmentedChunks = null;
          onProtocolError('Fragmented message too large');
          return;
        }
        if (fin) {
          const full = Buffer.concat(fragmentedChunks, accumulated).toString('utf8');
          fragmentedChunks = null;
          onText(full);
        }
      }
    }
  };
}

/**
 * Lightweight RFC 6455 WebSocket hub + on-demand sync coordinator for OpenBand bridges.
 *
 * OpenBand APP holds an outbound WSS connection to `/api/v1/bridge/ws` authenticated
 * with `OPENBAND_INGEST_TOKEN`. When a Personal Agent queries MCP/REST, the hub can request
 * a bounded-wait incremental pull from the phone before falling back cleanly to SQLite cache.
 */
export function createBridgeHub({
  authorize,
  cache,
  timeoutMs = DEFAULT_ON_DEMAND_TIMEOUT_MS,
  cooldownMs = DEFAULT_ON_DEMAND_COOLDOWN_MS,
  heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
  staleConnectionMs = DEFAULT_STALE_CONNECTION_MS
}) {
  const effectiveTimeoutMs = clampInt(
    timeoutMs ?? process.env.OPENBAND_ON_DEMAND_TIMEOUT_MS,
    DEFAULT_ON_DEMAND_TIMEOUT_MS,
    500,
    30_000
  );
  const effectiveCooldownMs = clampInt(
    cooldownMs ?? process.env.OPENBAND_ON_DEMAND_COOLDOWN_MS,
    DEFAULT_ON_DEMAND_COOLDOWN_MS,
    0,
    3_600_000
  );
  const effectiveHeartbeatMs = clampInt(heartbeatIntervalMs, DEFAULT_HEARTBEAT_INTERVAL_MS, 5_000, 90_000);
  const effectiveStaleMs = clampInt(staleConnectionMs, DEFAULT_STALE_CONNECTION_MS, 15_000, 300_000);

  /** @type {Set<object>} */
  const connections = new Set();
  /** @type {Map<string, { conn: object, promise: Promise<object>, resolve: Function, timer: any, startedAt: number, bridgeKey: string }>} */
  const pendingByReqId = new Map();
  /** @type {Map<string, Promise<object>>} */
  const inFlightByBridgeKey = new Map();
  /** @type {Map<string, number>} */
  const lastConfirmedFreshAt = new Map();

  let closed = false;

  const heartbeatTimer = setInterval(() => {
    const now = Date.now();
    for (const conn of connections) {
      if (now - conn.lastSeenAt > effectiveStaleMs) {
        conn.terminate();
        continue;
      }
      conn.sendPing();
    }
  }, effectiveHeartbeatMs);
  heartbeatTimer.unref?.();

  function pickConnection(requestedBridge = null) {
    let chosen = null;
    for (const conn of connections) {
      if (conn.closed) continue;
      if (requestedBridge && conn.bridgeId !== requestedBridge) continue;
      if (!chosen || conn.lastSeenAt > chosen.lastSeenAt) {
        chosen = conn;
      }
    }
    return chosen;
  }

  function resolveLastFreshMillis(requestedBridge, bridgeKey) {
    let latest = lastConfirmedFreshAt.get(bridgeKey) ?? 0;
    try {
      const status = cache.syncStatus(requestedBridge);
      if (status?.has_real_data && status?.synced_at) {
        const parsed = Date.parse(status.synced_at);
        if (Number.isFinite(parsed) && parsed > latest) {
          latest = parsed;
        }
      }
    } catch {
      // Ignore cache inspection failures.
    }
    return latest;
  }

  function settlePending(reqId, result) {
    const pending = pendingByReqId.get(reqId);
    if (!pending) return;
    pendingByReqId.delete(reqId);
    clearTimeout(pending.timer);
    if (inFlightByBridgeKey.get(pending.bridgeKey) === pending.promise) {
      inFlightByBridgeKey.delete(pending.bridgeKey);
    }
    if (result.status === 'synced' || result.status === 'no_new_data') {
      lastConfirmedFreshAt.set(pending.bridgeKey, Date.now());
      if (pending.conn.bridgeId) {
        lastConfirmedFreshAt.set(pending.conn.bridgeId, Date.now());
      }
    }
    pending.resolve(result);
  }

  function cleanupConnection(conn) {
    if (conn.closed) return;
    conn.closed = true;
    connections.delete(conn);
    for (const [reqId, pending] of pendingByReqId.entries()) {
      if (pending.conn === conn) {
        settlePending(reqId, {
          status: 'bridge_disconnected',
          waited_ms: Date.now() - pending.startedAt,
          bridge: conn.bridgeId
        });
      }
    }
  }

  function handleClientMessage(conn, rawText) {
    conn.lastSeenAt = Date.now();
    let msg;
    try {
      msg = JSON.parse(rawText);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'hello') {
      const nextBridgeId = typeof msg.bridge === 'string' && msg.bridge.trim()
        ? msg.bridge.trim().slice(0, 128)
        : conn.bridgeId;
      if (nextBridgeId) {
        // Close any stale duplicate socket from the same bridge device
        for (const existing of connections) {
          if (existing !== conn && existing.bridgeId === nextBridgeId) {
            existing.terminate();
          }
        }
        conn.bridgeId = nextBridgeId;
      }
      if (typeof msg.app_version === 'string') {
        conn.appVersion = msg.app_version.slice(0, 64);
      }
      conn.sendJson({
        type: 'hello_ack',
        bridge: conn.bridgeId,
        server_time: new Date().toISOString(),
        heartbeat_sec: Math.round(effectiveHeartbeatMs / 1000)
      });
      return;
    }

    if (msg.type === 'ping') {
      conn.sendJson({ type: 'pong', server_time: new Date().toISOString() });
      return;
    }

    if (msg.type === 'sync_done' && typeof msg.req_id === 'string') {
      const pending = pendingByReqId.get(msg.req_id);
      if (!pending || pending.conn !== conn) return;

      const rawOutcome = typeof msg.outcome === 'string' ? msg.outcome : 'error';
      const normalizedStatus = ['synced', 'no_new_data', 'busy', 'disconnected', 'unbound', 'bluetooth_unavailable', 'error']
        .includes(rawOutcome)
        ? rawOutcome
        : 'error';
      const addedRecords = Number.isInteger(msg.added_records) ? msg.added_records : 0;
      const pushedRecords = Number.isInteger(msg.pushed_records) ? msg.pushed_records : 0;
      const detail = typeof msg.message === 'string' && msg.message.trim()
        ? msg.message.trim().slice(0, 200)
        : undefined;

      settlePending(msg.req_id, {
        status: normalizedStatus,
        waited_ms: Date.now() - pending.startedAt,
        bridge: conn.bridgeId,
        added_records: addedRecords,
        pushed_records: pushedRecords,
        ...(detail ? { detail } : {})
      });
    }
  }

  function handleUpgrade(req, socket, head) {
    if (closed) {
      writeHttpRejection(socket, 503, 'Service Unavailable', { ok: false, error: 'Server shutting down.' });
      return;
    }

    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/api/v1/bridge/ws') {
      writeHttpRejection(socket, 404, 'Not Found', { ok: false, error: 'WebSocket endpoint not found.' });
      return;
    }

    const auth = authorize(req, 'ingest');
    if (!auth.ok) {
      writeHttpRejection(socket, auth.status, auth.status === 403 ? 'Forbidden' : 'Unauthorized', {
        ok: false,
        error: auth.error
      });
      return;
    }

    const upgradeHeader = String(req.headers.upgrade ?? '').toLowerCase();
    const wsKey = req.headers['sec-websocket-key'];
    if (upgradeHeader !== 'websocket' || typeof wsKey !== 'string' || !wsKey.trim()) {
      writeHttpRejection(socket, 400, 'Bad Request', { ok: false, error: 'Invalid WebSocket upgrade headers.' });
      return;
    }

    const acceptKey = createHash('sha1')
      .update(`${wsKey.trim()}${WS_MAGIC_GUID}`, 'utf8')
      .digest('base64');

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${acceptKey}\r\n` +
      '\r\n'
    );
    socket.setNoDelay?.(true);
    socket.setKeepAlive?.(true, 30_000);

    const initialBridgeId = url.searchParams.get('bridge')?.trim()?.slice(0, 128) || null;
    const now = Date.now();
    const conn = {
      id: randomBytes(8).toString('hex'),
      bridgeId: initialBridgeId,
      appVersion: null,
      connectedAt: new Date(now).toISOString(),
      lastSeenAt: now,
      closed: false,
      socket,
      sendFrame(opcode, payload) {
        if (conn.closed || socket.destroyed) return false;
        try {
          socket.write(encodeWsFrame(opcode, payload));
          return true;
        } catch {
          conn.terminate();
          return false;
        }
      },
      sendJson(obj) {
        return conn.sendFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'));
      },
      sendPing() {
        return conn.sendFrame(0x9, Buffer.from('hb', 'utf8'));
      },
      terminate() {
        if (conn.closed) return;
        try {
          socket.write(encodeWsFrame(0x8));
        } catch {
          // Ignore close frame write failure.
        }
        cleanupConnection(conn);
        socket.destroy();
      }
    };

    if (initialBridgeId) {
      for (const existing of connections) {
        if (existing.bridgeId === initialBridgeId) {
          existing.terminate();
        }
      }
    }
    connections.add(conn);

    const decode = createFrameDecoder({
      onText: text => handleClientMessage(conn, text),
      onPing: payload => {
        conn.lastSeenAt = Date.now();
        conn.sendFrame(0xA, payload);
      },
      onPong: () => {
        conn.lastSeenAt = Date.now();
      },
      onClose: () => {
        conn.sendFrame(0x8);
        cleanupConnection(conn);
        socket.end();
      },
      onProtocolError: () => {
        conn.terminate();
      }
    });

    socket.on('data', chunk => decode(chunk));
    socket.on('error', () => cleanupConnection(conn));
    socket.on('close', () => cleanupConnection(conn));

    if (head && head.length > 0) {
      decode(head);
    }
  }

  /**
   * Requests an incremental BLE->Cloud sync from an online phone bridge, bounded by `effectiveTimeoutMs`.
   * Coalesces concurrent callers (single-flight) and short-circuits within `effectiveCooldownMs`.
   * Never throws; always returns a structured status object so read endpoints seamlessly fall back to SQLite cache.
   */
  async function requestSync({ bridge = null, reason = 'mcp_read', force = false } = {}) {
    const conn = pickConnection(bridge);
    if (!conn) {
      return {
        status: 'bridge_offline',
        waited_ms: 0
      };
    }

    const bridgeKey = conn.bridgeId || bridge || '__default__';

    // Coalesce concurrent requests hitting the same bridge
    const existing = inFlightByBridgeKey.get(bridgeKey);
    if (existing) {
      return existing;
    }

    if (!force && effectiveCooldownMs > 0) {
      const lastFresh = resolveLastFreshMillis(bridge ?? conn.bridgeId, bridgeKey);
      const ageMs = Date.now() - lastFresh;
      if (lastFresh > 0 && ageMs >= 0 && ageMs < effectiveCooldownMs) {
        return {
          status: 'fresh_cache',
          waited_ms: 0,
          bridge: conn.bridgeId,
          cache_age_sec: Math.round(ageMs / 1000)
        };
      }
    }

    const reqId = `sync_${Date.now()}_${randomBytes(4).toString('hex')}`;
    const startedAt = Date.now();

    let resolveFn;
    const promise = new Promise(resolve => {
      resolveFn = resolve;
    });

    const timer = setTimeout(() => {
      settlePending(reqId, {
        status: 'timeout_using_cache',
        waited_ms: Date.now() - startedAt,
        bridge: conn.bridgeId
      });
    }, effectiveTimeoutMs);
    timer.unref?.();

    pendingByReqId.set(reqId, {
      conn,
      promise,
      resolve: resolveFn,
      timer,
      startedAt,
      bridgeKey
    });
    inFlightByBridgeKey.set(bridgeKey, promise);

    const sent = conn.sendJson({
      type: 'sync_now',
      req_id: reqId,
      reason,
      timeout_ms: effectiveTimeoutMs
    });

    if (!sent) {
      settlePending(reqId, {
        status: 'bridge_disconnected',
        waited_ms: Date.now() - startedAt,
        bridge: conn.bridgeId
      });
    }

    return promise;
  }

  function statusSummary() {
    const list = [];
    for (const conn of connections) {
      if (conn.closed) continue;
      list.push({
        bridge: conn.bridgeId,
        app_version: conn.appVersion,
        connected_at: conn.connectedAt,
        last_seen_at: new Date(conn.lastSeenAt).toISOString()
      });
    }
    return {
      connected_count: list.length,
      timeout_ms: effectiveTimeoutMs,
      cooldown_ms: effectiveCooldownMs,
      bridges: list
    };
  }

  function isBridgeOnline(requestedBridge = null) {
    return pickConnection(requestedBridge) !== null;
  }

  function markIngested(bridgeId) {
    if (!bridgeId) return;
    lastConfirmedFreshAt.set(bridgeId, Date.now());
  }

  function close() {
    closed = true;
    clearInterval(heartbeatTimer);
    for (const conn of [...connections]) {
      conn.terminate();
    }
  }

  return {
    handleUpgrade,
    requestSync,
    statusSummary,
    isBridgeOnline,
    markIngested,
    close
  };
}
