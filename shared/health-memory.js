import { DatabaseSync } from 'node:sqlite';
import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { wrapNodeSqlite } from './sqlite-adapter.js';
import {
  MEMORY_ALL_KEYS,
  MEMORY_EVENT_KEYS,
  MEMORY_INSTRUCTIONS,
  MEMORY_KEYS,
  MEMORY_KINDS,
  MEMORY_MODES,
  SENSITIVE_MEMORY_KEYS,
  healthMemoryTablePrefix,
  openHealthMemoryFromDb,
  parseMemoryLogPayload,
  registerMemoryTools,
  withHealthMemory
} from './health-memory-core.js';

export {
  MEMORY_ALL_KEYS,
  MEMORY_EVENT_KEYS,
  MEMORY_INSTRUCTIONS,
  MEMORY_KEYS,
  MEMORY_KINDS,
  MEMORY_MODES,
  SENSITIVE_MEMORY_KEYS,
  healthMemoryTablePrefix,
  openHealthMemoryFromDb,
  parseMemoryLogPayload,
  registerMemoryTools,
  withHealthMemory
};

export function openHealthMemory(directory, { timezone, location = 'local' } = {}) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, 'health-memory.sqlite');
  closeSync(openSync(file, 'a', 0o600));
  chmodSync(file, 0o600);
  const rawDb = new DatabaseSync(file);
  rawDb.exec(`
    PRAGMA busy_timeout=5000;
    PRAGMA secure_delete=ON;
  `);
  return openHealthMemoryFromDb(wrapNodeSqlite(rawDb), { timezone, location, ownsDb: true });
}
