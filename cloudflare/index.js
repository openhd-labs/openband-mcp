import { DEFAULT_SECURITY_HEADERS, jsonResponse } from './auth.js';
import { oauthCorsHeaders } from '../server/oauth-core.js';

export { OpenBandDurableObject } from './openband-do.js';

const CORS_PREFLIGHT_PATHS = new Set([
  '/mcp',
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/mcp',
  '/.well-known/oauth-authorization-server',
  '/.well-known/openid-configuration',
  '/oauth/register',
  '/oauth/token'
]);

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      const pathname = url.pathname;

      // Edge fast path for health checks: zero DO hop, zero secrets/PII.
      if (pathname === '/healthz') {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          return jsonResponse(405, { ok: false, error: 'Method not allowed.' }, { Allow: 'GET, HEAD' });
        }
        if (request.method === 'HEAD') {
          return new Response(null, {
            status: 200,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              ...DEFAULT_SECURITY_HEADERS
            }
          });
        }
        return jsonResponse(200, {
          ok: true,
          service: 'openband-server',
          runtime: 'cloudflare-workers'
        });
      }

      // Edge fast path for CORS preflight on MCP and OAuth endpoints.
      if (request.method === 'OPTIONS' && CORS_PREFLIGHT_PATHS.has(pathname)) {
        return new Response(null, {
          status: 204,
          headers: {
            ...oauthCorsHeaders(),
            ...DEFAULT_SECURITY_HEADERS
          }
        });
      }

      if (!env.OPENBAND_DO) {
        console.error(JSON.stringify({ message: 'missing OPENBAND_DO binding' }));
        return jsonResponse(500, { ok: false, error: 'Server binding OPENBAND_DO is not configured.' });
      }

      const stub = env.OPENBAND_DO.getByName('default');
      return await stub.fetch(request);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({ message: 'openband worker error', error: message }));
      return jsonResponse(500, { ok: false, error: 'Internal server error.' });
    }
  }
};
