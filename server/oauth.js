import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  MAX_OAUTH_BODY_BYTES,
  OAUTH_MEMORY_READ_SCOPE,
  OAUTH_MEMORY_WRITE_SCOPE,
  OAUTH_READ_SCOPE,
  createOAuthCore,
  isOAuthPath,
  oauthCorsHeaders
} from './oauth-core.js';

export {
  OAUTH_MEMORY_READ_SCOPE,
  OAUTH_MEMORY_WRITE_SCOPE,
  OAUTH_READ_SCOPE,
  oauthCorsHeaders
};

async function readNodeBodyBuffer(req, maxBytes = MAX_OAUTH_BODY_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error('Request body too large.');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

function loadLegacyClientsFile(clientsFilePath) {
  if (!clientsFilePath || !existsSync(clientsFilePath)) return [];
  try {
    const raw = JSON.parse(readFileSync(clientsFilePath, 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

export function createOAuthController({
  readToken,
  oauthPasscode = '',
  oauthSecret = '',
  publicUrl = '',
  dataDir = null,
  db = null,
  memoryGrant = null,
  accessTokenTtlSeconds,
  refreshTokenTtlSeconds
}) {
  const clientsFilePath = dataDir ? join(dataDir, 'oauth-clients.json') : null;

  const core = createOAuthCore({
    readToken,
    oauthPasscode,
    oauthSecret,
    publicUrl,
    db,
    memoryGrant,
    loadClients: clientsFilePath ? () => loadLegacyClientsFile(clientsFilePath) : null,
    persistClients: !db && clientsFilePath
      ? list => {
          try {
            mkdirSync(dataDir, { recursive: true });
            writeFileSync(clientsFilePath, JSON.stringify(list, null, 2), { encoding: 'utf8', mode: 0o600 });
          } catch (error) {
            console.error('openband-server oauth client persist warning:', error?.message ?? error);
          }
        }
      : null,
    accessTokenTtlSeconds,
    refreshTokenTtlSeconds
  });

  async function handleRequest(req, res, url) {
    if (!isOAuthPath(url.pathname)) return false;

    const origin = core.resolveOrigin(req);
    const fullUrl = new URL(`${url.pathname}${url.search}`, origin);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) headers.set(k, v.join(', '));
      else headers.set(k, String(v));
    }
    if (!headers.has('cf-connecting-ip') && !headers.has('x-forwarded-for') && req.socket?.remoteAddress) {
      headers.set('x-openband-remote-ip', req.socket.remoteAddress);
    }

    const method = req.method ?? 'GET';
    let body;
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      body = await readNodeBodyBuffer(req);
    }

    const webRequest = new Request(fullUrl, {
      method,
      headers,
      ...(body !== undefined ? { body } : {})
    });

    const response = await core.handleFetch(webRequest, fullUrl);
    if (!response) return false;

    const outHeaders = {};
    response.headers.forEach((value, key) => {
      outHeaders[key] = value;
    });
    res.writeHead(response.status, outHeaders);
    if (method === 'HEAD' || response.status === 204 || response.status === 302) {
      res.end();
    } else {
      const payload = Buffer.from(await response.arrayBuffer());
      res.end(payload);
    }
    return true;
  }

  return {
    handleRequest,
    handleFetch: core.handleFetch,
    handleFetchRequest: core.handleFetch,
    verifyAccessToken: core.verifyAccessToken,
    resolveOAuthMemoryGrant: core.resolveOAuthMemoryGrant,
    buildWwwAuthenticateHeader: core.buildWwwAuthenticateHeader,
    resolveOrigin: core.resolveOrigin
  };
}
