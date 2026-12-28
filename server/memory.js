import { join } from 'node:path';
import { openCache } from '../shared/cache.js';
import { openHealthMemory } from '../shared/health-memory.js';
import { createMemoryAccountsCore } from '../shared/memory-accounts.js';

// The credential, never a client-supplied bridge or subject, selects both stores.
export function createMemoryAccounts(input, { dataDir, defaultTimezone, reserved, equal }) {
  return createMemoryAccountsCore(input, {
    defaultTimezone,
    reserved,
    equal,
    missingStoreError: 'Memory requires a persistent data directory.',
    openStore: dataDir
      ? ({ subject, timezone }) => ({
          memory: openHealthMemory(join(dataDir, 'memory', subject), { timezone, location: 'server' }),
          cache: openCache(dataDir, { subjectId: subject })
        })
      : null
  });
}
