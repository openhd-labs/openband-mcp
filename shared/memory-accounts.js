import { z } from 'zod';
import { timezoneSchema } from './schema.js';

const token = z.string().min(32).max(512).regex(/^\S+$/);
const accountsSchema = z.array(z.object({
  subject: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  timezone: timezoneSchema.optional(),
  read: token.optional(),
  write: token.optional(),
  sync: token.optional()
}).strict()).max(100);

// The credential, never a client-supplied bridge or subject, selects both stores.
export function createMemoryAccountsCore(input, {
  openStore,
  defaultTimezone,
  reserved = [],
  equal,
  missingStoreError = 'Memory requires a persistent store.'
}) {
  let users;
  try {
    users = accountsSchema.parse(typeof input === 'string' ? JSON.parse(input || '[]') : input);
  } catch {
    throw new Error('Invalid OPENBAND_MEMORY_ACCOUNTS configuration.');
  }
  if (users.length && typeof openStore !== 'function') {
    throw new Error(missingStoreError);
  }
  const grants = [];
  const usersBySubject = new Map();
  for (const user of users) {
    if (usersBySubject.has(user.subject) || !(user.read || user.write)) {
      throw new Error('Memory accounts require unique subjects and credentials.');
    }
    usersBySubject.set(user.subject, user);
    for (const role of ['read', 'write', 'sync']) {
      const secret = user[role];
      if (!secret) continue;
      if (reserved.some(t => equal(t, secret)) || grants.some(g => equal(g.secret, secret))) {
        throw new Error('Memory credentials must be distinct from every other credential.');
      }
      grants.push({ secret, role, user });
    }
  }
  const stores = new Map();

  function getOrOpenStore(user) {
    const { subject, timezone = defaultTimezone } = user;
    if (!stores.has(subject)) {
      const store = openStore({ subject, timezone });
      stores.set(subject, { ...store, timezone });
    }
    return stores.get(subject);
  }

  function resolve(providedToken, forSync = false) {
    const grant = grants.find(g => equal(providedToken, g.secret));
    if (!grant || (grant.role === 'sync') !== forSync) return null;
    const store = getOrOpenStore(grant.user);
    return { ...store, subject: grant.user.subject, role: grant.role };
  }

  function hasSubject(subject) {
    return typeof subject === 'string' && usersBySubject.has(subject);
  }

  function resolveSubject(subject, role = 'read') {
    if (role !== 'read' && role !== 'write') return null;
    const user = usersBySubject.get(subject);
    if (!user) return null;
    const store = getOrOpenStore(user);
    return { ...store, subject: user.subject, role };
  }

  function close() {
    for (const { memory, cache } of stores.values()) {
      memory?.close?.();
      cache?.close?.();
    }
    stores.clear();
  }

  return { resolve, hasSubject, resolveSubject, close };
}

export function resolveOAuthMemoryConfig(accounts, { subject = '', role = '' } = {}) {
  const normalizedSubject = typeof subject === 'string' ? subject.trim() : '';
  const normalizedRole = typeof role === 'string' ? role.trim().toLowerCase() : '';
  if (!normalizedSubject) {
    return null;
  }
  const effectiveRole = normalizedRole || 'read';
  if (effectiveRole !== 'read' && effectiveRole !== 'write') {
    throw new Error('Invalid OPENBAND_OAUTH_MEMORY_ROLE: expected "read" or "write".');
  }
  if (!accounts || typeof accounts.hasSubject !== 'function' || !accounts.hasSubject(normalizedSubject)) {
    throw new Error(
      `OPENBAND_OAUTH_MEMORY_SUBJECT "${normalizedSubject}" is not configured in OPENBAND_MEMORY_ACCOUNTS.`
    );
  }
  return { subject: normalizedSubject, role: effectiveRole };
}
