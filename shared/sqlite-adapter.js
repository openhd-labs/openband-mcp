const ROLLBACK_SENTINEL = Symbol('sqlite_adapter_rollback');

export function splitSqlStatements(sql) {
  if (typeof sql !== 'string' || !sql.trim()) return [];
  const statements = [];
  let start = 0;
  let i = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLineComment = false;
  let inBlockComment = false;
  let hasToken = false;

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      i += 1;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (inSingle) {
      if (ch === "'" && next === "'") {
        i += 2;
        continue;
      }
      if (ch === "'") inSingle = false;
      i += 1;
      continue;
    }
    if (inDouble) {
      if (ch === '"' && next === '"') {
        i += 2;
        continue;
      }
      if (ch === '"') inDouble = false;
      i += 1;
      continue;
    }
    if (inBacktick) {
      if (ch === '`' && next === '`') {
        i += 2;
        continue;
      }
      if (ch === '`') inBacktick = false;
      i += 1;
      continue;
    }

    if (ch === '-' && next === '-') {
      inLineComment = true;
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 2;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      i += 1;
      continue;
    }
    if (ch === '`') {
      inBacktick = true;
      hasToken = true;
      i += 1;
      continue;
    }
    if (ch === ';') {
      const piece = sql.slice(start, i).trim();
      if (piece && hasToken) statements.push(piece);
      start = i + 1;
      hasToken = false;
      i += 1;
      continue;
    }
    if (!/\s/.test(ch)) {
      hasToken = true;
    }
    i += 1;
  }

  const tail = sql.slice(start).trim();
  if (tail && hasToken) statements.push(tail);
  return statements;
}

export function wrapNodeSqlite(db) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
    throw new TypeError('wrapNodeSqlite expects a node:sqlite DatabaseSync instance.');
  }
  let txDepth = 0;

  return {
    kind: 'node-sqlite',
    raw: db,
    exec(sql) {
      db.exec(sql);
    },
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        get(...params) {
          return stmt.get(...params);
        },
        all(...params) {
          return stmt.all(...params);
        },
        run(...params) {
          return stmt.run(...params);
        }
      };
    },
    transaction(fn, options = {}) {
      const preview = options === true || Boolean(options?.preview);
      if (txDepth === 0) {
        db.exec('BEGIN IMMEDIATE');
        txDepth += 1;
        try {
          const result = fn();
          db.exec(preview ? 'ROLLBACK' : 'COMMIT');
          return result;
        } catch (error) {
          try {
            db.exec('ROLLBACK');
          } catch {
            // Ignore secondary rollback failure.
          }
          throw error;
        } finally {
          txDepth -= 1;
        }
      }

      const savepoint = `sp_${txDepth}`;
      db.exec(`SAVEPOINT ${savepoint}`);
      txDepth += 1;
      try {
        const result = fn();
        if (preview) {
          db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        }
        db.exec(`RELEASE SAVEPOINT ${savepoint}`);
        return result;
      } catch (error) {
        try {
          db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          db.exec(`RELEASE SAVEPOINT ${savepoint}`);
        } catch {
          // Ignore secondary rollback failure.
        }
        throw error;
      } finally {
        txDepth -= 1;
      }
    },
    close() {
      db.close();
    }
  };
}

export function wrapDurableObjectSql(sql, storage = null) {
  if (!sql || typeof sql.exec !== 'function') {
    throw new TypeError('wrapDurableObjectSql expects a Durable Object SqlStorage instance.');
  }

  return {
    kind: 'durable-object-sql',
    raw: sql,
    exec(query) {
      for (const stmt of splitSqlStatements(query)) {
        const cursor = sql.exec(stmt);
        if (cursor && typeof cursor.toArray === 'function') {
          cursor.toArray();
        }
      }
    },
    prepare(query) {
      return {
        get(...params) {
          const rows = sql.exec(query, ...params).toArray();
          return rows.length > 0 ? rows[0] : undefined;
        },
        all(...params) {
          return sql.exec(query, ...params).toArray();
        },
        run(...params) {
          const cursor = sql.exec(query, ...params);
          if (cursor && typeof cursor.toArray === 'function') {
            cursor.toArray();
          }
          return {
            changes: typeof cursor?.rowsWritten === 'number' ? cursor.rowsWritten : 0,
            lastInsertRowid: undefined
          };
        }
      };
    },
    transaction(fn, options = {}) {
      const preview = options === true || Boolean(options?.preview);
      if (!storage || typeof storage.transactionSync !== 'function') {
        if (preview) {
          throw new Error('Preview transaction rollback requires Durable Object storage.transactionSync.');
        }
        return fn();
      }
      let previewResult;
      try {
        return storage.transactionSync(() => {
          const result = fn();
          if (preview) {
            previewResult = result;
            throw ROLLBACK_SENTINEL;
          }
          return result;
        });
      } catch (error) {
        if (error === ROLLBACK_SENTINEL) {
          return previewResult;
        }
        throw error;
      }
    },
    close() {
      // Durable Object SQLite lifecycle is managed by the Workers runtime.
    }
  };
}
