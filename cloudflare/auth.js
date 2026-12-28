import { createHash, timingSafeEqual } from 'node:crypto';
import { validDay } from '../shared/schema.js';

export const MAX_SYNC_BODY_BYTES = 4 * 1024 * 1024;

export const DEFAULT_SECURITY_HEADERS = Object.freeze({
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff'
});

/**
 * Constant-time token comparison using fixed-length SHA-256 digests so
 * secret length differences are never leaked via timing.
 */
export function timingSafeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  if (!provided || !expected) return false;
  const providedDigest = createHash('sha256').update(provided, 'utf8').digest();
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

export function extractBearerToken(authorizationHeader) {
  if (typeof authorizationHeader !== 'string') return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(authorizationHeader);
  return match ? match[1] : null;
}

export function extractWebSocketToken(request, url) {
  const fromHeader = extractBearerToken(request.headers.get('authorization'));
  if (fromHeader) return fromHeader;
  const fromQuery = url.searchParams.get('token')?.trim();
  return fromQuery || null;
}

export function jsonResponse(status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...DEFAULT_SECURITY_HEADERS,
      ...extraHeaders
    }
  });
}

export function clampInt(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(parsed)));
}

export function parseIntParam(raw, fallback, min, max, name) {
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

export function parseBoolParam(raw, fallback = false) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  return raw === 'true' || raw === '1' || raw === 'yes';
}

export function parseOptionalDayParam(raw, name = 'date') {
  if (raw === null || raw === '') return undefined;
  if (!validDay(raw)) {
    const error = new Error(`Query parameter "${name}" must be a valid YYYY-MM-DD date.`);
    error.statusCode = 400;
    throw error;
  }
  return raw;
}

/**
 * Streams a Web Request body with a strict byte cap so oversized payloads are
 * rejected with HTTP 413 without buffering unbounded data into Worker memory.
 */
export async function readJsonBody(request, maxBytes = MAX_SYNC_BODY_BYTES) {
  const declaredLength = request.headers.get('content-length');
  if (declaredLength !== null && /^\d+$/.test(declaredLength)) {
    const length = Number.parseInt(declaredLength, 10);
    // For small overruns let the bounded reader consume the final chunk.
    // Returning mid-upload can reset the connection before the client sees 413.
    if (length > maxBytes + 65536) {
      const error = new Error(`Request body exceeded ${maxBytes} bytes limit.`);
      error.statusCode = 413;
      throw error;
    }
  }

  if (!request.body) {
    const error = new Error('Request body must be non-empty JSON.');
    error.statusCode = 400;
    throw error;
  }

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        if (total !== Number(declaredLength)) await reader.cancel().catch(() => {});
        const error = new Error(`Request body exceeded ${maxBytes} bytes limit.`);
        error.statusCode = 413;
        throw error;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const text = new TextDecoder('utf-8').decode(combined);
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

export function withExtraHeaders(response, extraHeaders) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(extraHeaders)) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}
