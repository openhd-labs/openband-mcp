import { DEFAULT_SUBJECT_ID, normalizeRecord } from './schema.js';

function getColumns(db, table) {
  if (!/^[a-zA-Z0-9_]+$/.test(table)) {
    throw new Error(`Invalid SQLite table name: ${table}`);
  }
  return new Set(
    db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map(row => row.name)
  );
}

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS progress (
      bridge TEXT PRIMARY KEY,
      cursor INTEGER NOT NULL,
      synced_at TEXT NOT NULL,
      subject_id TEXT NOT NULL DEFAULT 'self',
      timezone TEXT
    );
    CREATE TABLE IF NOT EXISTS records (
      bridge TEXT NOT NULL,
      id TEXT NOT NULL,
      kind TEXT NOT NULL,
      day TEXT NOT NULL,
      payload TEXT NOT NULL,
      subject_id TEXT NOT NULL DEFAULT 'self',
      updated_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY(bridge, id)
    );
  `);

  const progressCols = getColumns(db, 'progress');
  if (!progressCols.has('subject_id')) {
    db.exec(`ALTER TABLE progress ADD COLUMN subject_id TEXT NOT NULL DEFAULT 'self';`);
  }
  if (!progressCols.has('timezone')) {
    db.exec(`ALTER TABLE progress ADD COLUMN timezone TEXT;`);
  }

  const recordCols = getColumns(db, 'records');
  if (!recordCols.has('subject_id')) {
    db.exec(`ALTER TABLE records ADD COLUMN subject_id TEXT NOT NULL DEFAULT 'self';`);
  }
  if (!recordCols.has('updated_at')) {
    db.exec(`ALTER TABLE records ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';`);
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS records_day ON records(bridge, kind, day);
    CREATE INDEX IF NOT EXISTS records_subject_day ON records(subject_id, kind, day);
    CREATE INDEX IF NOT EXISTS records_subject_bridge_day ON records(subject_id, bridge, kind, day);
  `);
}

export function openCacheFromDb(db, options = {}) {
  const defaultSubjectId = options.subjectId ?? DEFAULT_SUBJECT_ID;
  const path = options.path ?? ':memory:';
  const ownsDb = options.ownsDb !== false;

  migrate(db);

  const progressStmt = db.prepare(
    'SELECT bridge, cursor, synced_at, subject_id, timezone FROM progress WHERE bridge = ?'
  );
  const progressBySubjectStmt = db.prepare(
    'SELECT bridge, cursor, synced_at, subject_id, timezone FROM progress WHERE subject_id = ? ORDER BY synced_at DESC, bridge ASC'
  );
  const recordCountsByBridgeStmt = db.prepare(
    'SELECT bridge, COUNT(*) AS count FROM records WHERE subject_id = ? GROUP BY bridge'
  );
  const nonDemoBridgeExistsStmt = db.prepare(
    `SELECT 1 AS found FROM records WHERE subject_id = ? AND bridge != 'demo' LIMIT 1`
  );
  const totalCountSubjectStmt = db.prepare(
    'SELECT COUNT(*) AS count FROM records WHERE subject_id = ?'
  );
  const existingRecordStmt = db.prepare(
    'SELECT payload FROM records WHERE bridge = ? AND id = ?'
  );
  const putStmt = db.prepare(`
    INSERT INTO records (bridge, id, kind, day, payload, subject_id, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(bridge, id) DO UPDATE SET
      kind = excluded.kind,
      day = excluded.day,
      payload = excluded.payload,
      subject_id = excluded.subject_id,
      updated_at = excluded.updated_at
  `);
  const advanceStmt = db.prepare(`
    INSERT INTO progress (bridge, cursor, synced_at, subject_id, timezone)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(bridge) DO UPDATE SET
      cursor = excluded.cursor,
      synced_at = excluded.synced_at,
      subject_id = excluded.subject_id,
      timezone = COALESCE(excluded.timezone, progress.timezone)
  `);

  const recordSubjectByBridgeStmt = db.prepare(
    'SELECT subject_id FROM records WHERE bridge = ? LIMIT 1'
  );
  const rangeByBridgeStmt = db.prepare(`
    SELECT payload FROM records
    WHERE bridge = ? AND subject_id = ? AND kind = ? AND day BETWEEN ? AND ?
    ORDER BY day, id
  `);
  const rangeBySubjectNonDemoStmt = db.prepare(`
    SELECT payload FROM records
    WHERE subject_id = ? AND bridge != 'demo' AND kind = ? AND day BETWEEN ? AND ?
    ORDER BY day, id
  `);
  const rangeBySubjectAllStmt = db.prepare(`
    SELECT payload FROM records
    WHERE subject_id = ? AND kind = ? AND day BETWEEN ? AND ?
    ORDER BY day, id
  `);

  const rangeWithBridgeByBridgeStmt = db.prepare(`
    SELECT bridge, payload FROM records
    WHERE bridge = ? AND subject_id = ? AND kind = ? AND day BETWEEN ? AND ?
    ORDER BY day, id
  `);
  const rangeWithBridgeBySubjectNonDemoStmt = db.prepare(`
    SELECT bridge, payload FROM records
    WHERE subject_id = ? AND bridge != 'demo' AND kind = ? AND day BETWEEN ? AND ?
    ORDER BY day, id
  `);
  const rangeWithBridgeBySubjectAllStmt = db.prepare(`
    SELECT bridge, payload FROM records
    WHERE subject_id = ? AND kind = ? AND day BETWEEN ? AND ?
    ORDER BY day, id
  `);

  const daysByBridgeStmt = db.prepare(`
    SELECT DISTINCT day FROM records
    WHERE bridge = ? AND subject_id = ? AND kind = ?
    ORDER BY day ASC
  `);
  const daysBySubjectNonDemoStmt = db.prepare(`
    SELECT DISTINCT day FROM records
    WHERE subject_id = ? AND bridge != 'demo' AND kind = ?
    ORDER BY day ASC
  `);
  const daysBySubjectAllStmt = db.prepare(`
    SELECT DISTINCT day FROM records
    WHERE subject_id = ? AND kind = ?
    ORDER BY day ASC
  `);

  const latestByBridgeStmt = db.prepare(`
    SELECT payload FROM records
    WHERE bridge = ? AND subject_id = ? AND kind = ?
    ORDER BY day DESC, id DESC LIMIT 1
  `);
  const latestBySubjectNonDemoStmt = db.prepare(`
    SELECT payload FROM records
    WHERE subject_id = ? AND bridge != 'demo' AND kind = ?
    ORDER BY day DESC, id DESC LIMIT 1
  `);
  const latestBySubjectAllStmt = db.prepare(`
    SELECT payload FROM records
    WHERE subject_id = ? AND kind = ?
    ORDER BY day DESC, id DESC LIMIT 1
  `);

  const latestAnyByBridgeStmt = db.prepare(`
    SELECT payload FROM records
    WHERE bridge = ? AND subject_id = ?
    ORDER BY day DESC, updated_at DESC, id DESC LIMIT 1
  `);
  const latestAnyBySubjectNonDemoStmt = db.prepare(`
    SELECT payload FROM records
    WHERE subject_id = ? AND bridge != 'demo'
    ORDER BY day DESC, updated_at DESC, id DESC LIMIT 1
  `);
  const latestAnyBySubjectAllStmt = db.prepare(`
    SELECT payload FROM records
    WHERE subject_id = ?
    ORDER BY day DESC, updated_at DESC, id DESC LIMIT 1
  `);

  const countByBridgeStmt = db.prepare(`
    SELECT COUNT(*) AS count FROM records
    WHERE bridge = ? AND subject_id = ? AND kind = ?
  `);
  const countBySubjectNonDemoStmt = db.prepare(`
    SELECT COUNT(*) AS count FROM records
    WHERE subject_id = ? AND bridge != 'demo' AND kind = ?
  `);
  const countBySubjectAllStmt = db.prepare(`
    SELECT COUNT(*) AS count FROM records
    WHERE subject_id = ? AND kind = ?
  `);

  function hasRealData(subjectId = defaultSubjectId) {
    return Boolean(nonDemoBridgeExistsStmt.get(subjectId));
  }

  function subjectIdForBridge(bridge) {
    if (typeof bridge === 'string' && bridge.length > 0 && bridge !== '*') {
      const prog = progressStmt.get(bridge);
      if (prog?.subject_id) return prog.subject_id;
      const rec = recordSubjectByBridgeStmt.get(bridge);
      if (rec?.subject_id) return rec.subject_id;
    }
    return defaultSubjectId;
  }

  function resolveScope(bridge, queryOptions = {}) {
    const includeAllBridges = Boolean(queryOptions.includeAllBridges ?? queryOptions.include_all_bridges);
    const subjectId = queryOptions.subjectId ?? subjectIdForBridge(bridge);
    if (!includeAllBridges && typeof bridge === 'string' && bridge.length > 0 && bridge !== '*') {
      return { mode: 'bridge', bridge, subjectId };
    }
    if (queryOptions.includeDemo) {
      return { mode: 'all', subjectId };
    }
    if (hasRealData(subjectId)) {
      return { mode: 'non_demo', subjectId };
    }
    return { mode: 'all', subjectId };
  }

  function upsertRecord(bridge, rawRow, subjectId, now) {
    const row = normalizeRecord(rawRow, subjectId);
    if (typeof row.revision === 'number') {
      const existing = existingRecordStmt.get(bridge, row.id);
      if (existing) {
        try {
          const parsed = JSON.parse(existing.payload);
          if (typeof parsed.revision === 'number' && row.revision < parsed.revision) {
            return false;
          }
        } catch {
          // Corrupt payload falls through to overwrite.
        }
      }
    }
    putStmt.run(bridge, row.id, row.kind, row.day, JSON.stringify(row), subjectId, now);
    return true;
  }

  return {
    path,
    db,
    progress(bridge) {
      const row = bridge ? progressStmt.get(bridge) : null;
      return row
        ? {
            cursor: row.cursor,
            synced_at: row.synced_at || null,
            timezone: row.timezone ?? null,
            subject_id: row.subject_id ?? defaultSubjectId
          }
        : { cursor: 0, synced_at: null, timezone: null, subject_id: defaultSubjectId };
    },

    bridges(subjectId = defaultSubjectId) {
      const rows = progressBySubjectStmt.all(subjectId);
      const countMap = new Map(
        recordCountsByBridgeStmt.all(subjectId).map(item => [item.bridge, item.count])
      );
      const seen = new Set();
      const list = rows.map(row => {
        seen.add(row.bridge);
        return {
          bridge: row.bridge,
          subject_id: row.subject_id,
          cursor: row.cursor,
          synced_at: row.synced_at || null,
          timezone: row.timezone ?? null,
          record_count: countMap.get(row.bridge) ?? 0
        };
      });
      for (const [bridge, count] of countMap.entries()) {
        if (!seen.has(bridge)) {
          list.push({
            bridge,
            subject_id: subjectId,
            cursor: 0,
            synced_at: null,
            timezone: null,
            record_count: count
          });
        }
      }
      return list;
    },

    syncStatus(bridge = null, subjectId = defaultSubjectId) {
      const allBridges = this.bridges(subjectId);
      const realData = hasRealData(subjectId);
      if (typeof bridge === 'string' && bridge.length > 0 && bridge !== '*') {
        const current = this.progress(bridge);
        return {
          subject_id: subjectId,
          active_bridge: bridge,
          cursor: current.cursor,
          synced_at: current.synced_at,
          timezone: current.subject_id === subjectId ? current.timezone : null,
          has_real_data: bridge !== 'demo' && (allBridges.find(b => b.bridge === bridge)?.record_count ?? 0) > 0,
          bridges: allBridges
        };
      }
      const nonEmptyBridges = allBridges.filter(b => b.record_count > 0);
      const preferred = realData
        ? nonEmptyBridges.filter(b => b.bridge !== 'demo')
        : nonEmptyBridges;
      const primary = preferred[0] ?? null;
      return {
        subject_id: subjectId,
        active_bridge: primary?.bridge ?? null,
        cursor: primary?.cursor ?? 0,
        synced_at: primary?.synced_at ?? null,
        timezone: primary?.timezone ?? null,
        has_real_data: realData,
        bridges: allBridges
      };
    },

    isEmpty(subjectId = defaultSubjectId) {
      return (totalCountSubjectStmt.get(subjectId)?.count ?? 0) === 0;
    },

    subjectIdForBridge,

    range(bridge, kind, start, end, queryOptions = {}) {
      const scope = resolveScope(bridge, queryOptions);
      let rows;
      if (scope.mode === 'bridge') {
        rows = rangeByBridgeStmt.all(scope.bridge, scope.subjectId, kind, start, end);
      } else if (scope.mode === 'non_demo') {
        rows = rangeBySubjectNonDemoStmt.all(scope.subjectId, kind, start, end);
      } else {
        rows = rangeBySubjectAllStmt.all(scope.subjectId, kind, start, end);
      }
      return rows.map(row => JSON.parse(row.payload));
    },

    rangeWithBridge(bridge, kind, start, end, queryOptions = {}) {
      const scope = resolveScope(bridge, queryOptions);
      let rows;
      if (scope.mode === 'bridge') {
        rows = rangeWithBridgeByBridgeStmt.all(scope.bridge, scope.subjectId, kind, start, end);
      } else if (scope.mode === 'non_demo') {
        rows = rangeWithBridgeBySubjectNonDemoStmt.all(scope.subjectId, kind, start, end);
      } else {
        rows = rangeWithBridgeBySubjectAllStmt.all(scope.subjectId, kind, start, end);
      }
      return rows.map(row => ({ bridge: row.bridge, record: JSON.parse(row.payload) }));
    },

    days(bridge, kind, queryOptions = {}) {
      const scope = resolveScope(bridge, queryOptions);
      let rows;
      if (scope.mode === 'bridge') {
        rows = daysByBridgeStmt.all(scope.bridge, scope.subjectId, kind);
      } else if (scope.mode === 'non_demo') {
        rows = daysBySubjectNonDemoStmt.all(scope.subjectId, kind);
      } else {
        rows = daysBySubjectAllStmt.all(scope.subjectId, kind);
      }
      return rows.map(row => row.day);
    },

    latest(bridge, kind, queryOptions = {}) {
      const scope = resolveScope(bridge, queryOptions);
      let row;
      if (scope.mode === 'bridge') {
        row = latestByBridgeStmt.get(scope.bridge, scope.subjectId, kind);
      } else if (scope.mode === 'non_demo') {
        row = latestBySubjectNonDemoStmt.get(scope.subjectId, kind);
      } else {
        row = latestBySubjectAllStmt.get(scope.subjectId, kind);
      }
      return row ? JSON.parse(row.payload) : null;
    },

    latestAny(bridge, queryOptions = {}) {
      const scope = resolveScope(bridge, queryOptions);
      let row;
      if (scope.mode === 'bridge') {
        row = latestAnyByBridgeStmt.get(scope.bridge, scope.subjectId);
      } else if (scope.mode === 'non_demo') {
        row = latestAnyBySubjectNonDemoStmt.get(scope.subjectId);
      } else {
        row = latestAnyBySubjectAllStmt.get(scope.subjectId);
      }
      return row ? JSON.parse(row.payload) : null;
    },

    count(bridge, kind, queryOptions = {}) {
      const scope = resolveScope(bridge, queryOptions);
      let row;
      if (scope.mode === 'bridge') {
        row = countByBridgeStmt.get(scope.bridge, scope.subjectId, kind);
      } else if (scope.mode === 'non_demo') {
        row = countBySubjectNonDemoStmt.get(scope.subjectId, kind);
      } else {
        row = countBySubjectAllStmt.get(scope.subjectId, kind);
      }
      return row?.count ?? 0;
    },

    apply(bridge, after, page, now, complete = true, applyOptions = {}) {
      const subjectId = applyOptions.subjectId ?? page.subject_id ?? defaultSubjectId;
      return db.transaction(() => {
        const current = progressStmt.get(bridge);
        if ((current?.cursor ?? 0) !== after) {
          return false;
        }
        for (const row of page.records) {
          upsertRecord(bridge, row, subjectId, now);
        }
        advanceStmt.run(
          bridge,
          page.cursor,
          complete ? now : (current?.synced_at ?? ''),
          subjectId,
          page.timezone ?? current?.timezone ?? null
        );
        return true;
      });
    },

    ingest(bridge, batch, now = new Date().toISOString(), ingestOptions = {}) {
      const subjectId = ingestOptions.subjectId ?? batch.subject_id ?? defaultSubjectId;
      return db.transaction(() => {
        const current = progressStmt.get(bridge);
        let accepted = 0;
        for (const row of batch.records) {
          if (upsertRecord(bridge, row, subjectId, now)) accepted += 1;
        }
        const nextCursor = Math.max(current?.cursor ?? 0, batch.cursor ?? 0);
        const timezone = batch.timezone ?? current?.timezone ?? null;
        advanceStmt.run(bridge, nextCursor, now, subjectId, timezone);
        return {
          ok: true,
          bridge,
          subject_id: subjectId,
          accepted,
          cursor: nextCursor,
          synced_at: now
        };
      });
    },

    close: () => (ownsDb ? db.close() : undefined)
  };
}
