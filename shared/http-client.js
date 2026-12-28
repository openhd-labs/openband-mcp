import { USER_AGENT } from './updates.js';
export { USER_AGENT };

// Server probes and integration tests use the same identity as the CLI.
export function openBandFetch(url, options = {}) {
  const headers = new Headers(options.headers);
  headers.set('User-Agent', USER_AGENT);
  return fetch(url, { ...options, headers });
}
