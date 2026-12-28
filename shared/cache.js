import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { wrapNodeSqlite } from './sqlite-adapter.js';
import { openCacheFromDb } from './cache-core.js';

export { openCacheFromDb };

export function openCache(directory, options = {}) {
  if (directory) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = directory ? join(directory, 'cache.sqlite') : ':memory:';
  const rawDb = new DatabaseSync(path);
  if (directory) chmodSync(path, 0o600);

  rawDb.exec('PRAGMA busy_timeout=5000;');
  if (directory) {
    rawDb.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;');
  }

  return openCacheFromDb(wrapNodeSqlite(rawDb), { ...options, path, ownsDb: true });
}
