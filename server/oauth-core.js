import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const OAUTH_READ_SCOPE = 'openband:read';
export const OAUTH_MEMORY_READ_SCOPE = 'openband:memory:read';
export const OAUTH_MEMORY_WRITE_SCOPE = 'openband:memory:write';
const ACCESS_TOKEN_TTL_SECONDS = 3600;
const REFRESH_TOKEN_TTL_SECONDS = 90 * 24 * 3600;
const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
const MAX_AUTH_CODES = 500;
const MAX_REGISTERED_CLIENTS = 200;
export const MAX_OAUTH_BODY_BYTES = 64 * 1024;
const FAIL_WINDOW_MS = 5 * 60 * 1000;
const MAX_FAILURES_PER_WINDOW = 10;

const OAUTH_PATHS = new Set([
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/mcp',
  '/.well-known/oauth-authorization-server',
  '/.well-known/openid-configuration',
  '/oauth/register',
  '/oauth/authorize',
  '/oauth/token'
]);

const CORS_OAUTH_PATHS = new Set([
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/mcp',
  '/.well-known/oauth-authorization-server',
  '/.well-known/openid-configuration',
  '/oauth/register',
  '/oauth/token'
]);

const utf8Decoder = new TextDecoder();

function timingSafeTextEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const da = createHash('sha256').update(a, 'utf8').digest();
  const db = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(da, db);
}

function base64UrlEncode(buf) {
  return Buffer.from(buf).toString('base64url');
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isValidRedirectUri(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return false;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.hash) return false;
  if (parsed.protocol === 'https:') return Boolean(parsed.hostname);
  if (parsed.protocol === 'http:') {
    const h = parsed.hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
  }
  return false;
}

function isCimdClientId(clientId) {
  if (typeof clientId !== 'string' || clientId.length > 2048) return false;
  try {
    const parsed = new URL(clientId);
    return parsed.protocol === 'https:' && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function isOAuthPath(pathname) {
  return OAUTH_PATHS.has(pathname);
}

export function oauthCorsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, MCP-Protocol-Version, Mcp-Session-Id',
    'Access-Control-Expose-Headers': 'WWW-Authenticate, Mcp-Session-Id'
  };
}

function getHeader(reqOrHeaders, name) {
  if (!reqOrHeaders) return '';
  const headers = reqOrHeaders.headers ?? reqOrHeaders;
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    return headers.get(name) ?? '';
  }
  const val = headers[name.toLowerCase()];
  if (Array.isArray(val)) return val.join(', ');
  return typeof val === 'string' ? val : '';
}

function jsonResponse(status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Pragma': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      ...oauthCorsHeaders(),
      ...extraHeaders
    }
  });
}

function htmlResponse(status, html) {
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Pragma': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'"
    }
  });
}

function redirectResponse(location, extraHeaders = {}) {
  return new Response(null, {
    status: 302,
    headers: {
      Location: location,
      ...extraHeaders
    }
  });
}

async function readWebBodyText(request, maxBytes = MAX_OAUTH_BODY_BYTES) {
  const contentLength = Number.parseInt(getHeader(request, 'content-length'), 10);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    const err = new Error('Request body too large.');
    err.statusCode = 413;
    throw err;
  }
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          const err = new Error('Request body too large.');
          err.statusCode = 413;
          throw err;
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) return '';
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return utf8Decoder.decode(merged);
}

async function parseTokenBody(request) {
  const contentType = getHeader(request, 'content-type').toLowerCase();
  const text = await readWebBodyText(request);
  if (!text.trim()) return {};
  if (contentType.includes('application/json')) {
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      const err = new Error('Malformed JSON request body.');
      err.statusCode = 400;
      throw err;
    }
  }
  const params = new URLSearchParams(text);
  const out = {};
  for (const [k, v] of params.entries()) {
    out[k] = v;
  }
  return out;
}

function extractBasicClientCredentials(authorizationHeader) {
  if (typeof authorizationHeader !== 'string') return null;
  const match = /^Basic\s+(\S+)\s*$/i.exec(authorizationHeader);
  if (!match) return null;
  try {
    const decoded = Buffer.from(match[1], 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    if (idx < 0) return null;
    return {
      client_id: decodeURIComponent(decoded.slice(0, idx)),
      client_secret: decodeURIComponent(decoded.slice(idx + 1))
    };
  } catch {
    return null;
  }
}

function normalizePublicUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function renderAuthorizePage({
  clientName,
  clientId,
  redirectHost,
  scope,
  resource,
  memoryGrant = null,
  params,
  errorMessage = ''
}) {
  const hiddenInputs = Object.entries(params)
    .filter(([, v]) => typeof v === 'string' && v.length > 0)
    .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`)
    .join('\n      ');

  const errorBanner = errorMessage
    ? `<div class="error" role="alert">${escapeHtml(errorMessage)}</div>`
    : '';

  const isMemoryWrite = memoryGrant?.role === 'write';
  const isMemoryRead = memoryGrant?.role === 'read';
  const badgeText = isMemoryWrite ? 'OpenBand · OAuth 2.1 with Health Memory editing'
    : isMemoryRead ? 'OpenBand · OAuth 2.1 with read-only Health Memory' : 'OpenBand · OAuth 2.1 read-only access';
  const introHtml = isMemoryWrite
    ? 'This app can read wearable data and <strong>read, change and delete</strong> Health Memory. It cannot upload wearable data.'
    : isMemoryRead ? 'This app can read wearable data and non-sensitive Health Memory. It cannot change data.'
    : 'This app may read wearable data including sleep, heart rate, activity and recovery. It cannot change data.';
  const memoryMetaRow = memoryGrant
    ? `<div class="row"><span class="label">Memory access</span><span class="val">${escapeHtml(isMemoryWrite ? `Read and write (${memoryGrant.subject})` : `Read only, non-sensitive (${memoryGrant.subject})`)}</span></div>`
    : '';
  const memoryWarningBanner = isMemoryWrite
    ? `<div class="warn">Warning: <code>OPENBAND_OAUTH_MEMORY_ROLE=write</code> is enabled. This agent can read and change your profile, events, habits and check-ins.</div>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>OpenBand authorization</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      background: #0b0d12;
      color: #eef2f6;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .card {
      width: 100%;
      max-width: 420px;
      background: #141923;
      border: 1px solid #263042;
      border-radius: 16px;
      padding: 24px;
      box-shadow: 0 18px 40px rgba(0, 0, 0, 0.45);
    }
    .badge {
      display: inline-block;
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.04em;
      color: #34d399;
      background: rgba(52, 211, 153, 0.12);
      border: 1px solid rgba(52, 211, 153, 0.3);
      border-radius: 999px;
      padding: 4px 10px;
      margin-bottom: 12px;
    }
    h1 { margin: 0 0 8px; font-size: 20px; line-height: 1.3; }
    p { margin: 0 0 16px; color: #9aa7bd; font-size: 14px; line-height: 1.5; }
    .meta {
      background: #0e131b;
      border: 1px solid #202938;
      border-radius: 12px;
      padding: 12px 14px;
      margin-bottom: 16px;
      font-size: 13px;
    }
    .row { display: flex; justify-content: space-between; gap: 12px; padding: 4px 0; }
    .label { color: #7f8ea8; flex-shrink: 0; }
    .val { color: #e2e8f0; text-align: right; word-break: break-all; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    label.field { display: block; font-size: 13px; color: #cbd5e1; margin-bottom: 6px; font-weight: 500; }
    input[type="password"] {
      width: 100%;
      padding: 11px 12px;
      border-radius: 10px;
      border: 1px solid #2e3b52;
      background: #0b0f17;
      color: #fff;
      font-size: 15px;
      margin-bottom: 16px;
    }
    input[type="password"]:focus { outline: none; border-color: #34d399; }
    .error {
      background: rgba(239, 68, 68, 0.14);
      border: 1px solid rgba(239, 68, 68, 0.4);
      color: #fca5a5;
      padding: 10px 12px;
      border-radius: 10px;
      font-size: 13px;
      margin-bottom: 14px;
    }
    .warn {
      background: rgba(245, 158, 11, 0.14);
      border: 1px solid rgba(245, 158, 11, 0.4);
      color: #fcd34d;
      padding: 10px 12px;
      border-radius: 10px;
      font-size: 13px;
      line-height: 1.5;
      margin-bottom: 14px;
    }
    .actions { display: flex; gap: 10px; }
    button {
      flex: 1;
      padding: 11px 14px;
      border-radius: 10px;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      border: 1px solid transparent;
    }
    button.approve { background: #10b981; color: #052e1c; }
    button.approve:hover { background: #34d399; }
    button.deny { background: #1e2636; color: #cbd5e1; border-color: #2f3b52; }
    button.deny:hover { background: #283347; }
    .hint { margin-top: 14px; font-size: 12px; color: #74849d; line-height: 1.5; }
  </style>
</head>
<body>
  <main class="card">
    <div class="badge">${escapeHtml(badgeText)}</div>
    <h1>Allow this app to access your health data?</h1>
    <p>${introHtml}</p>
    <div class="meta">
      <div class="row"><span class="label">Application</span><span class="val">${escapeHtml(clientName)}</span></div>
      <div class="row"><span class="label">Client ID</span><span class="val">${escapeHtml(clientId)}</span></div>
      <div class="row"><span class="label">Redirect host</span><span class="val">${escapeHtml(redirectHost)}</span></div>
      <div class="row"><span class="label">Scope</span><span class="val">${escapeHtml(scope)}</span></div>
      ${memoryMetaRow}
      ${resource ? `<div class="row"><span class="label">Resource</span><span class="val">${escapeHtml(resource)}</span></div>` : ''}
    </div>
    ${memoryWarningBanner}
    ${errorBanner}
    <form method="POST" action="/oauth/authorize" autocomplete="off">
      ${hiddenInputs}
      <label class="field" for="passcode">${isMemoryWrite ? 'OPENBAND_OAUTH_PASSCODE' : 'Personal passcode or read token'}</label>
      <input id="passcode" name="passcode" type="password" autocapitalize="off" spellcheck="false" autocorrect="off" required autofocus placeholder="${isMemoryWrite ? 'OPENBAND_OAUTH_PASSCODE' : 'Enter your passcode or read token'}">
      <div class="actions">
        <button class="deny" type="submit" name="decision" value="deny" formnovalidate>Deny</button>
        <button class="approve" type="submit" name="decision" value="approve">Authorize</button>
      </div>
    </form>
    <div class="hint">Approve only if you initiated this connection.</div>
  </main>
</body>
</html>`;
}

function isValidClientRecord(item) {
  return Boolean(
    item &&
    typeof item === 'object' &&
    typeof item.client_id === 'string' &&
    item.client_id.length > 0 &&
    Array.isArray(item.redirect_uris)
  );
}

function normalizeMemoryGrant(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const subject = typeof raw.subject === 'string' ? raw.subject.trim() : '';
  const role = typeof raw.role === 'string' ? raw.role.trim().toLowerCase() : '';
  if (!subject) return null;
  if (role !== 'read' && role !== 'write') {
    throw new Error('Invalid OAuth memory grant role: expected "read" or "write".');
  }
  return { subject, role };
}

function scopesForMemoryGrant(grant) {
  if (!grant) return [OAUTH_READ_SCOPE];
  return grant.role === 'write'
    ? [OAUTH_READ_SCOPE, OAUTH_MEMORY_WRITE_SCOPE]
    : [OAUTH_READ_SCOPE, OAUTH_MEMORY_READ_SCOPE];
}

export function createOAuthCore({
  readToken,
  oauthPasscode = '',
  oauthSecret = '',
  publicUrl = '',
  db = null,
  memoryGrant = null,
  loadClients = null,
  persistClients = null,
  accessTokenTtlSeconds = ACCESS_TOKEN_TTL_SECONDS,
  refreshTokenTtlSeconds = REFRESH_TOKEN_TTL_SECONDS
}) {
  const configuredOrigin = normalizePublicUrl(publicUrl);
  const liveMemoryGrant = normalizeMemoryGrant(memoryGrant);
  const activeScopes = scopesForMemoryGrant(liveMemoryGrant);
  const activeScopeString = activeScopes.join(' ');
  const signingKey = oauthSecret
    ? createHash('sha256').update(oauthSecret, 'utf8').digest()
    : createHmac('sha256', readToken).update('openband-oauth-signing-v1', 'utf8').digest();

  const memoryClients = new Map();
  const memoryAuthCodes = new Map();
  const failedAttempts = new Map();

  let getClientStmt = null;
  let upsertClientStmt = null;
  let insertIgnoreClientStmt = null;
  let pruneClientsStmt = null;
  let deleteExpiredCodesStmt = null;
  let insertCodeStmt = null;
  let pruneCodesStmt = null;
  let getCodeStmt = null;
  let deleteCodeStmt = null;

  if (db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS oauth_clients (
        client_id TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        issued_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_auth_codes (
        code TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);
    getClientStmt = db.prepare('SELECT payload FROM oauth_clients WHERE client_id = ?');
    upsertClientStmt = db.prepare(`
      INSERT INTO oauth_clients (client_id, payload, issued_at)
      VALUES (?, ?, ?)
      ON CONFLICT(client_id) DO UPDATE SET
        payload = excluded.payload,
        issued_at = excluded.issued_at
    `);
    insertIgnoreClientStmt = db.prepare(`
      INSERT OR IGNORE INTO oauth_clients (client_id, payload, issued_at)
      VALUES (?, ?, ?)
    `);
    pruneClientsStmt = db.prepare(`
      DELETE FROM oauth_clients
      WHERE client_id NOT IN (
        SELECT client_id FROM oauth_clients ORDER BY issued_at DESC, rowid DESC LIMIT ?
      )
    `);
    deleteExpiredCodesStmt = db.prepare('DELETE FROM oauth_auth_codes WHERE expires_at <= ?');
    insertCodeStmt = db.prepare(`
      INSERT INTO oauth_auth_codes (code, payload, expires_at)
      VALUES (?, ?, ?)
      ON CONFLICT(code) DO UPDATE SET
        payload = excluded.payload,
        expires_at = excluded.expires_at
    `);
    pruneCodesStmt = db.prepare(`
      DELETE FROM oauth_auth_codes
      WHERE code NOT IN (
        SELECT code FROM oauth_auth_codes ORDER BY expires_at DESC, rowid DESC LIMIT ?
      )
    `);
    getCodeStmt = db.prepare('SELECT payload, expires_at FROM oauth_auth_codes WHERE code = ?');
    deleteCodeStmt = db.prepare('DELETE FROM oauth_auth_codes WHERE code = ?');
  }

  function importClients(list) {
    if (!Array.isArray(list) || list.length === 0) return 0;
    const valid = list.filter(isValidClientRecord);
    if (valid.length === 0) return 0;
    if (db) {
      let imported = 0;
      db.transaction(() => {
        for (const item of valid) {
          const existing = getClientStmt.get(item.client_id);
          if (existing) continue;
          const issuedAt = typeof item.client_id_issued_at === 'number'
            ? item.client_id_issued_at
            : Math.floor(Date.now() / 1000);
          insertIgnoreClientStmt.run(item.client_id, JSON.stringify(item), issuedAt);
          imported += 1;
        }
        pruneClientsStmt.run(MAX_REGISTERED_CLIENTS);
      });
      return imported;
    }
    let imported = 0;
    for (const item of valid) {
      if (!memoryClients.has(item.client_id)) {
        memoryClients.set(item.client_id, item);
        imported += 1;
      }
    }
    while (memoryClients.size > MAX_REGISTERED_CLIENTS) {
      const oldest = memoryClients.keys().next().value;
      if (!oldest) break;
      memoryClients.delete(oldest);
    }
    return imported;
  }

  if (typeof loadClients === 'function') {
    try {
      const initial = loadClients();
      importClients(initial);
    } catch {
      // Ignore corrupt initial client cache and start clean.
    }
  }

  function getClient(clientId) {
    if (db) {
      const row = getClientStmt.get(clientId);
      if (!row) return null;
      try {
        const parsed = JSON.parse(row.payload);
        return isValidClientRecord(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }
    return memoryClients.get(clientId) ?? null;
  }

  function saveClient(record) {
    if (db) {
      db.transaction(() => {
        const issuedAt = typeof record.client_id_issued_at === 'number'
          ? record.client_id_issued_at
          : Math.floor(Date.now() / 1000);
        upsertClientStmt.run(record.client_id, JSON.stringify(record), issuedAt);
        pruneClientsStmt.run(MAX_REGISTERED_CLIENTS);
      });
      return;
    }
    memoryClients.set(record.client_id, record);
    while (memoryClients.size > MAX_REGISTERED_CLIENTS) {
      const oldest = memoryClients.keys().next().value;
      if (!oldest) break;
      memoryClients.delete(oldest);
    }
    if (typeof persistClients === 'function') {
      persistClients(Array.from(memoryClients.values()).slice(-MAX_REGISTERED_CLIENTS));
    }
  }

  function pruneMemoryAuthCodes() {
    const now = Date.now();
    for (const [code, entry] of memoryAuthCodes.entries()) {
      if (entry.expiresAt <= now) {
        memoryAuthCodes.delete(code);
      }
    }
    while (memoryAuthCodes.size > MAX_AUTH_CODES) {
      const oldest = memoryAuthCodes.keys().next().value;
      if (!oldest) break;
      memoryAuthCodes.delete(oldest);
    }
  }

  function storeAuthCode(code, entry) {
    if (db) {
      db.transaction(() => {
        deleteExpiredCodesStmt.run(Date.now());
        insertCodeStmt.run(code, JSON.stringify(entry), entry.expiresAt);
        pruneCodesStmt.run(MAX_AUTH_CODES);
      });
      return;
    }
    pruneMemoryAuthCodes();
    memoryAuthCodes.set(code, entry);
  }

  function consumeAuthCode(code) {
    if (!code) return null;
    if (db) {
      return db.transaction(() => {
        const now = Date.now();
        deleteExpiredCodesStmt.run(now);
        const row = getCodeStmt.get(code);
        if (!row) return null;
        deleteCodeStmt.run(code);
        if (row.expires_at <= now) return null;
        try {
          return JSON.parse(row.payload);
        } catch {
          return null;
        }
      });
    }
    pruneMemoryAuthCodes();
    const entry = memoryAuthCodes.get(code);
    memoryAuthCodes.delete(code);
    if (!entry || entry.expiresAt <= Date.now()) return null;
    return entry;
  }

  function getClientIp(request) {
    const forwarded = (
      getHeader(request, 'cf-connecting-ip') ||
      getHeader(request, 'x-forwarded-for') ||
      getHeader(request, 'x-openband-remote-ip')
    ).split(',')[0].trim();
    return forwarded || request?.socket?.remoteAddress || 'unknown';
  }

  function isRateLimited(ip) {
    const now = Date.now();
    const record = failedAttempts.get(ip);
    if (!record) return false;
    if (now - record.windowStart > FAIL_WINDOW_MS) {
      failedAttempts.delete(ip);
      return false;
    }
    return record.count >= MAX_FAILURES_PER_WINDOW;
  }

  function recordFailure(ip) {
    const now = Date.now();
    const record = failedAttempts.get(ip);
    if (!record || now - record.windowStart > FAIL_WINDOW_MS) {
      failedAttempts.set(ip, { windowStart: now, count: 1 });
    } else {
      record.count += 1;
    }
  }

  function clearFailures(ip) {
    failedAttempts.delete(ip);
  }

  function resolveOrigin(reqOrOrigin) {
    if (configuredOrigin) return configuredOrigin;
    if (typeof reqOrOrigin === 'string') {
      return normalizePublicUrl(reqOrOrigin) ?? reqOrOrigin;
    }
    const forwardedProto = getHeader(reqOrOrigin, 'x-forwarded-proto').split(',')[0].trim().toLowerCase();
    const forwardedHost = getHeader(reqOrOrigin, 'x-forwarded-host').split(',')[0].trim();
    if (forwardedHost) {
      const proto = forwardedProto === 'https' || forwardedProto === 'http'
        ? forwardedProto
        : (reqOrOrigin?.socket?.encrypted ? 'https' : 'http');
      return `${proto}://${forwardedHost}`;
    }
    if (typeof reqOrOrigin?.url === 'string' && /^https?:\/\//i.test(reqOrOrigin.url)) {
      try {
        const parsed = new URL(reqOrOrigin.url);
        const proto = forwardedProto === 'https' || forwardedProto === 'http'
          ? forwardedProto
          : parsed.protocol.slice(0, -1);
        return `${proto}://${parsed.host}`;
      } catch {
        // Fall through to header-based resolution.
      }
    }
    const proto = forwardedProto === 'https' || forwardedProto === 'http'
      ? forwardedProto
      : (reqOrOrigin?.socket?.encrypted ? 'https' : 'http');
    const host = (getHeader(reqOrOrigin, 'host') || 'localhost').split(',')[0].trim();
    return `${proto}://${host}`;
  }

  function signToken(prefix, payload) {
    const encoded = base64UrlEncode(JSON.stringify(payload));
    const sig = createHmac('sha256', signingKey).update(`${prefix}.${encoded}`, 'utf8').digest('base64url');
    return `${prefix}_${encoded}.${sig}`;
  }

  function verifySignedToken(token, expectedPrefix) {
    if (typeof token !== 'string') return null;
    const prefixWithUnderscore = `${expectedPrefix}_`;
    if (!token.startsWith(prefixWithUnderscore)) return null;
    const rest = token.slice(prefixWithUnderscore.length);
    const dot = rest.indexOf('.');
    if (dot <= 0) return null;
    const encoded = rest.slice(0, dot);
    const providedSig = rest.slice(dot + 1);
    if (!encoded || !providedSig) return null;
    const expectedSig = createHmac('sha256', signingKey).update(`${expectedPrefix}.${encoded}`, 'utf8').digest('base64url');
    if (!timingSafeTextEqual(providedSig, expectedSig)) return null;
    try {
      const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
      if (!payload || typeof payload !== 'object') return null;
      const nowSec = Math.floor(Date.now() / 1000);
      if (typeof payload.exp !== 'number' || payload.exp <= nowSec) return null;
      return payload;
    } catch {
      return null;
    }
  }

  function resolveEffectiveMemoryGrant(tokenLike) {
    if (!liveMemoryGrant || !tokenLike || typeof tokenLike !== 'object') return null;
    if (tokenLike.memory_subject !== liveMemoryGrant.subject) return null;
    const tokenRole = tokenLike.memory_role;
    const tokenScopes = String(tokenLike.scp ?? tokenLike.scope ?? '').split(/\s+/).filter(Boolean);
    const hasWrite = tokenRole === 'write' && tokenScopes.includes(OAUTH_MEMORY_WRITE_SCOPE);
    const hasRead =
      (tokenRole === 'read' && tokenScopes.includes(OAUTH_MEMORY_READ_SCOPE)) ||
      hasWrite;
    if (!hasRead) return null;
    if (liveMemoryGrant.role === 'write' && hasWrite) {
      return { subject: liveMemoryGrant.subject, role: 'write' };
    }
    return { subject: liveMemoryGrant.subject, role: 'read' };
  }

  function issueTokenResponse({ clientId, scope, resource, memoryGrant: tokenGrant = null }) {
    const effectiveGrant = normalizeMemoryGrant(tokenGrant);
    const effectiveScope = effectiveGrant
      ? scopesForMemoryGrant(effectiveGrant).join(' ')
      : OAUTH_READ_SCOPE;
    const finalScope = scope && effectiveGrant ? effectiveScope : (scope || OAUTH_READ_SCOPE);
    const nowSec = Math.floor(Date.now() / 1000);
    const memoryClaims = effectiveGrant
      ? { memory_subject: effectiveGrant.subject, memory_role: effectiveGrant.role }
      : {};
    const accessPayload = {
      typ: 'at',
      sub: 'self',
      cid: clientId,
      scp: finalScope,
      aud: resource,
      ...memoryClaims,
      iat: nowSec,
      exp: nowSec + accessTokenTtlSeconds
    };
    const refreshPayload = {
      typ: 'rt',
      sub: 'self',
      cid: clientId,
      scp: finalScope,
      aud: resource,
      ...memoryClaims,
      iat: nowSec,
      exp: nowSec + refreshTokenTtlSeconds
    };
    return {
      access_token: signToken('ob_at', accessPayload),
      token_type: 'Bearer',
      expires_in: accessTokenTtlSeconds,
      refresh_token: signToken('ob_rt', refreshPayload),
      scope: finalScope
    };
  }

  function verifyPasscode(provided) {
    if (typeof provided !== 'string' || !provided) return false;
    if (oauthPasscode && timingSafeTextEqual(provided, oauthPasscode)) return true;
    return liveMemoryGrant?.role !== 'write' && timingSafeTextEqual(provided, readToken);
  }

  function resolveAuthorizeClient(clientId, redirectUri) {
    if (!clientId || !redirectUri || !isValidRedirectUri(redirectUri)) {
      return { ok: false, error: 'Invalid client_id or redirect_uri.' };
    }
    const registered = getClient(clientId);
    if (registered) {
      if (!registered.redirect_uris.includes(redirectUri)) {
        return { ok: false, error: 'redirect_uri does not match registered client.' };
      }
      return { ok: true, client: registered, isCimd: false };
    }
    if (isCimdClientId(clientId)) {
      const host = new URL(clientId).host;
      return {
        ok: true,
        client: {
          client_id: clientId,
          client_name: host,
          redirect_uris: [redirectUri],
          token_endpoint_auth_method: 'none'
        },
        isCimd: true
      };
    }
    return { ok: false, error: 'Unknown client_id. Register via /oauth/register first.' };
  }

  function buildWwwAuthenticateHeader(originOrReq) {
    const origin = resolveOrigin(originOrReq);
    return `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="${activeScopeString}"`;
  }

  function verifyAccessToken(token) {
    const payload = verifySignedToken(token, 'ob_at');
    if (!payload || payload.typ !== 'at') return null;
    const scopes = String(payload.scp ?? '').split(/\s+/).filter(Boolean);
    if (!scopes.includes(OAUTH_READ_SCOPE)) return null;
    return payload;
  }

  function buildRedirect(redirectUri, queryParams) {
    const target = new URL(redirectUri);
    for (const [k, v] of Object.entries(queryParams)) {
      if (typeof v === 'string' && v.length > 0) {
        target.searchParams.set(k, v);
      }
    }
    return target.toString();
  }

  async function handleFetch(request, parsedUrl = null) {
    const url = parsedUrl ?? new URL(request.url);
    const pathname = url.pathname;
    if (!OAUTH_PATHS.has(pathname)) return null;

    if (CORS_OAUTH_PATHS.has(pathname) && request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: { ...oauthCorsHeaders(), 'Cache-Control': 'no-store' }
      });
    }

    if (
      pathname === '/.well-known/oauth-protected-resource' ||
      pathname === '/.well-known/oauth-protected-resource/mcp'
    ) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return jsonResponse(405, { error: 'method_not_allowed' }, { Allow: 'GET, HEAD, OPTIONS' });
      }
      const origin = resolveOrigin(request);
      if (request.method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...oauthCorsHeaders() }
        });
      }
      return jsonResponse(200, {
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        bearer_methods_supported: ['header'],
        scopes_supported: [...activeScopes]
      });
    }

    if (
      pathname === '/.well-known/oauth-authorization-server' ||
      pathname === '/.well-known/openid-configuration'
    ) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return jsonResponse(405, { error: 'method_not_allowed' }, { Allow: 'GET, HEAD, OPTIONS' });
      }
      const origin = resolveOrigin(request);
      if (request.method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...oauthCorsHeaders() }
        });
      }
      return jsonResponse(200, {
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
        scopes_supported: [...activeScopes],
        client_id_metadata_document_supported: true
      });
    }

    if (pathname === '/oauth/register') {
      if (request.method !== 'POST') {
        return jsonResponse(405, { error: 'method_not_allowed' }, { Allow: 'POST, OPTIONS' });
      }
      let raw;
      try {
        raw = await readWebBodyText(request);
      } catch (err) {
        return jsonResponse(err.statusCode ?? 400, {
          error: 'invalid_client_metadata',
          error_description: err.message
        });
      }
      let body;
      try {
        body = JSON.parse(raw || '{}');
      } catch {
        return jsonResponse(400, { error: 'invalid_client_metadata', error_description: 'Malformed JSON body.' });
      }
      const redirectUris = Array.isArray(body?.redirect_uris) ? body.redirect_uris : [];
      if (redirectUris.length === 0 || !redirectUris.every(isValidRedirectUri)) {
        return jsonResponse(400, {
          error: 'invalid_redirect_uri',
          error_description: 'redirect_uris must be a non-empty array of valid https (or localhost http) URLs.'
        });
      }
      const authMethod = ['none', 'client_secret_post', 'client_secret_basic'].includes(body?.token_endpoint_auth_method)
        ? body.token_endpoint_auth_method
        : 'none';
      const clientName = typeof body?.client_name === 'string' && body.client_name.trim()
        ? body.client_name.trim().slice(0, 120)
        : new URL(redirectUris[0]).host;

      const clientId = `obc_${randomBytes(16).toString('hex')}`;
      const clientSecret = authMethod === 'none' ? undefined : `obs_${randomBytes(24).toString('hex')}`;
      const issuedAt = Math.floor(Date.now() / 1000);

      const record = {
        client_id: clientId,
        ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
        client_id_issued_at: issuedAt,
        client_name: clientName,
        redirect_uris: [...new Set(redirectUris)],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: authMethod,
        scope: activeScopeString
      };

      saveClient(record);
      return jsonResponse(201, record);
    }

    if (pathname === '/oauth/authorize') {
      if (request.method === 'GET') {
        const responseType = url.searchParams.get('response_type') ?? '';
        const clientId = url.searchParams.get('client_id') ?? '';
        const redirectUri = url.searchParams.get('redirect_uri') ?? '';
        const state = url.searchParams.get('state') ?? '';
        const codeChallenge = url.searchParams.get('code_challenge') ?? '';
        const codeChallengeMethod = (url.searchParams.get('code_challenge_method') ?? 'S256').toUpperCase();
        const resource = url.searchParams.get('resource') ?? `${resolveOrigin(request)}/mcp`;

        const clientCheck = resolveAuthorizeClient(clientId, redirectUri);
        if (!clientCheck.ok) {
          return jsonResponse(400, { error: 'invalid_request', error_description: clientCheck.error });
        }
        if (responseType !== 'code') {
          return redirectResponse(buildRedirect(redirectUri, { error: 'unsupported_response_type', state }));
        }
        if (!codeChallenge || codeChallengeMethod !== 'S256') {
          return redirectResponse(buildRedirect(redirectUri, {
            error: 'invalid_request',
            error_description: 'PKCE S256 code_challenge is required.',
            state
          }));
        }

        const html = renderAuthorizePage({
          clientName: clientCheck.client.client_name || clientId,
          clientId,
          redirectHost: new URL(redirectUri).host,
          scope: activeScopeString,
          resource,
          memoryGrant: liveMemoryGrant,
          params: {
            response_type: responseType,
            client_id: clientId,
            redirect_uri: redirectUri,
            state,
            scope: activeScopeString,
            code_challenge: codeChallenge,
            code_challenge_method: codeChallengeMethod,
            resource
          }
        });
        return htmlResponse(200, html);
      }

      if (request.method === 'POST') {
        let formText;
        try {
          formText = await readWebBodyText(request);
        } catch (err) {
          return jsonResponse(err.statusCode ?? 400, {
            error: 'invalid_request',
            error_description: err.message
          });
        }
        const form = new URLSearchParams(formText);
        const responseType = form.get('response_type') ?? '';
        const clientId = form.get('client_id') ?? '';
        const redirectUri = form.get('redirect_uri') ?? '';
        const state = form.get('state') ?? '';
        const codeChallenge = form.get('code_challenge') ?? '';
        const codeChallengeMethod = (form.get('code_challenge_method') ?? 'S256').toUpperCase();
        const resource = form.get('resource') ?? `${resolveOrigin(request)}/mcp`;
        const decision = form.get('decision') ?? '';
        const passcode = (form.get('passcode') ?? '').trim();

        const clientCheck = resolveAuthorizeClient(clientId, redirectUri);
        if (!clientCheck.ok) {
          return jsonResponse(400, { error: 'invalid_request', error_description: clientCheck.error });
        }
        if (responseType !== 'code' || !codeChallenge || codeChallengeMethod !== 'S256') {
          return redirectResponse(buildRedirect(redirectUri, { error: 'invalid_request', state }));
        }
        if (decision !== 'approve') {
          return redirectResponse(buildRedirect(redirectUri, { error: 'access_denied', state }));
        }

        const ip = getClientIp(request);
        if (isRateLimited(ip)) {
          const html = renderAuthorizePage({
            clientName: clientCheck.client.client_name || clientId,
            clientId,
            redirectHost: new URL(redirectUri).host,
            scope: activeScopeString,
            resource,
            memoryGrant: liveMemoryGrant,
            params: {
              response_type: responseType,
              client_id: clientId,
              redirect_uri: redirectUri,
              state,
              scope: activeScopeString,
              code_challenge: codeChallenge,
              code_challenge_method: codeChallengeMethod,
              resource
            },
            errorMessage: 'Too many attempts. Wait five minutes and retry.'
          });
          return htmlResponse(429, html);
        }

        if (!verifyPasscode(passcode)) {
          recordFailure(ip);
          const html = renderAuthorizePage({
            clientName: clientCheck.client.client_name || clientId,
            clientId,
            redirectHost: new URL(redirectUri).host,
            scope: activeScopeString,
            resource,
            memoryGrant: liveMemoryGrant,
            params: {
              response_type: responseType,
              client_id: clientId,
              redirect_uri: redirectUri,
              state,
              scope: activeScopeString,
              code_challenge: codeChallenge,
              code_challenge_method: codeChallengeMethod,
              resource
            },
            errorMessage: 'Invalid passcode. Check the configured passcode or read token.'
          });
          return htmlResponse(401, html);
        }

        clearFailures(ip);
        const code = `oba_${randomBytes(24).toString('hex')}`;
        storeAuthCode(code, {
          clientId,
          redirectUri,
          codeChallenge,
          resource,
          scope: activeScopeString,
          ...(liveMemoryGrant ? { memory_subject: liveMemoryGrant.subject, memory_role: liveMemoryGrant.role } : {}),
          expiresAt: Date.now() + AUTH_CODE_TTL_MS
        });

        return redirectResponse(buildRedirect(redirectUri, { code, state }), {
          'Cache-Control': 'no-store'
        });
      }

      return jsonResponse(405, { error: 'method_not_allowed' }, { Allow: 'GET, POST' });
    }

    if (pathname === '/oauth/token') {
      if (request.method !== 'POST') {
        return jsonResponse(405, { error: 'method_not_allowed' }, { Allow: 'POST, OPTIONS' });
      }
      let body;
      try {
        body = await parseTokenBody(request);
      } catch (err) {
        return jsonResponse(err.statusCode ?? 400, {
          error: 'invalid_request',
          error_description: err.message
        });
      }
      const basic = extractBasicClientCredentials(getHeader(request, 'authorization'));
      const clientId = String(body.client_id ?? basic?.client_id ?? '');
      const clientSecret = String(body.client_secret ?? basic?.client_secret ?? '');
      const grantType = String(body.grant_type ?? '');

      if (!clientId) {
        return jsonResponse(400, { error: 'invalid_request', error_description: 'client_id is required.' });
      }

      const registered = getClient(clientId);
      if (registered && registered.client_secret) {
        if (!timingSafeTextEqual(clientSecret, registered.client_secret)) {
          return jsonResponse(401, { error: 'invalid_client', error_description: 'Invalid client_secret.' });
        }
      }

      if (grantType === 'authorization_code') {
        const code = String(body.code ?? '');
        const redirectUri = String(body.redirect_uri ?? '');
        const codeVerifier = String(body.code_verifier ?? '');

        const entry = consumeAuthCode(code);
        if (!entry || entry.expiresAt <= Date.now()) {
          return jsonResponse(400, { error: 'invalid_grant', error_description: 'Invalid or expired authorization code.' });
        }
        if (entry.clientId !== clientId || entry.redirectUri !== redirectUri) {
          return jsonResponse(400, { error: 'invalid_grant', error_description: 'client_id or redirect_uri mismatch.' });
        }
        if (!codeVerifier) {
          return jsonResponse(400, { error: 'invalid_grant', error_description: 'code_verifier is required.' });
        }
        const computedChallenge = createHash('sha256').update(codeVerifier, 'utf8').digest('base64url');
        if (!timingSafeTextEqual(computedChallenge, entry.codeChallenge)) {
          return jsonResponse(400, { error: 'invalid_grant', error_description: 'PKCE verification failed.' });
        }

        const effectiveGrant = resolveEffectiveMemoryGrant(entry);
        return jsonResponse(200, issueTokenResponse({
          clientId,
          scope: scopesForMemoryGrant(effectiveGrant).join(' '),
          resource: entry.resource,
          memoryGrant: effectiveGrant
        }));
      }

      if (grantType === 'refresh_token') {
        const refreshToken = String(body.refresh_token ?? '');
        const payload = verifySignedToken(refreshToken, 'ob_rt');
        if (!payload || payload.typ !== 'rt') {
          return jsonResponse(400, { error: 'invalid_grant', error_description: 'Invalid or expired refresh_token.' });
        }
        if (payload.cid !== clientId) {
          return jsonResponse(400, { error: 'invalid_grant', error_description: 'refresh_token client_id mismatch.' });
        }
        const effectiveGrant = resolveEffectiveMemoryGrant(payload);
        return jsonResponse(200, issueTokenResponse({
          clientId,
          scope: scopesForMemoryGrant(effectiveGrant).join(' '),
          resource: payload.aud || `${resolveOrigin(request)}/mcp`,
          memoryGrant: effectiveGrant
        }));
      }

      return jsonResponse(400, {
        error: 'unsupported_grant_type',
        error_description: 'Supported grants: authorization_code, refresh_token.'
      });
    }

    return null;
  }

  return {
    isOAuthPath,
    handleFetch,
    handleFetchRequest: handleFetch,
    verifyAccessToken,
    resolveOAuthMemoryGrant: resolveEffectiveMemoryGrant,
    buildWwwAuthenticateHeader,
    resolveOrigin,
    importClients
  };
}
