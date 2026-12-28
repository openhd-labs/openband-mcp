import { z } from 'zod';
import { daySchema, timezoneSchema } from './schema.js';

const utf8Encoder = new TextEncoder();
const randomUUID = () => globalThis.crypto.randomUUID();

const id = z.string().uuid();
const active = z.object({
  id, revision:z.number().int().positive().max(4096), versions:z.array(id).min(1).max(4096),
  kind:z.enum(['profile','event','checkin']), key:z.string().max(48),
  value:z.union([z.number().finite(),z.string().trim().min(1).max(280)]),
  day:daySchema, time:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullable(),
  timezone:timezoneSchema, recorded_at:z.string().datetime()
}).strict().refine(r=>r.revision===r.versions.length && new Set(r.versions).size===r.revision);
const deleted = z.object({id,deleted:z.literal(true)}).strict();
const batch = z.array(z.union([deleted,active])).max(10000);
export const maxSyncBytes = 4*1024*1024;

function invalid(message='Invalid memory exchange.') {
  throw Object.assign(new Error(message),{statusCode:400});
}

export function checkBatch(input) {
  const result=batch.safeParse(input);
  if (!result.success || new Set(result.data.map(r=>r.id)).size!==result.data.length) invalid();
  if (utf8Encoder.encode(JSON.stringify(result.data)).byteLength>maxSyncBytes) invalid('Memory exchange exceeds 4 MiB.');
  return result.data;
}

// Values stay local until explicit sync. Only opaque version IDs travel for old revisions.
export function createMemorySync(db, transaction, mode, validate, { tablePrefix = '' } = {}) {
  if (typeof tablePrefix !== 'string' || !/^[a-zA-Z0-9_]*$/.test(tablePrefix)) {
    throw new Error('Invalid SQLite tablePrefix.');
  }
  const memoriesTable = `${tablePrefix}memories`;
  const currentMemoryView = `${tablePrefix}current_memory`;
  const versionsTable = `${tablePrefix}memory_versions`;
  const deletionsTable = `${tablePrefix}memory_deletions`;
  const peerTable = `${tablePrefix}memory_peer`;

  db.exec(`
    CREATE TABLE IF NOT EXISTS ${versionsTable}(
      id TEXT NOT NULL, revision INTEGER NOT NULL, version TEXT NOT NULL,
      PRIMARY KEY(id,revision)
    );
    CREATE TABLE IF NOT EXISTS ${deletionsTable}(id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS ${peerTable}(id INTEGER PRIMARY KEY CHECK(id=1), endpoint TEXT NOT NULL);
  `);
  function append(id,revision) {
    db.prepare(`INSERT INTO ${versionsTable} VALUES(?,?,?)`).run(id,revision,randomUUID());
  }
  transaction(()=>{
    const missing = db.prepare(`SELECT id,revision FROM ${memoriesTable} WHERE sensitive=0
      EXCEPT SELECT id,revision FROM ${versionsTable}`).all();
    for (const row of missing) append(row.id,row.revision);
  });
  function enabled() {
    if (mode()==='paused') throw Object.assign(new Error('Memory paused.'),{statusCode:409});
  }
  function snapshot() {
    enabled();
    const rows=db.prepare(`SELECT id,revision,kind,key,value,day,time,timezone,recorded_at
      FROM ${currentMemoryView} WHERE sensitive=0 ORDER BY id`).all();
    const versions=db.prepare(`SELECT version FROM ${versionsTable} WHERE id=? ORDER BY revision`);
    const list=rows.map(r=>({...r,value:JSON.parse(r.value),versions:versions.all(r.id).map(v=>v.version)}));
    for (const {id} of db.prepare(`SELECT id FROM ${deletionsTable} ORDER BY id`).all())
      list.push({id,deleted:true});
    return checkBatch(list);
  }
  function bind(endpoint) {
    transaction(()=>{
      enabled();
      db.prepare(`INSERT OR IGNORE INTO ${peerTable} VALUES(1,?)`).run(endpoint);
      if (db.prepare(`SELECT endpoint FROM ${peerTable}`).get().endpoint !== endpoint)
        throw new Error('This memory belongs to another server or subject. Use a separate data directory.');
    });
  }
  function erase(id) {
    db.prepare(`DELETE FROM ${memoriesTable} WHERE id=?`).run(id);
    db.prepare(`DELETE FROM ${versionsTable} WHERE id=?`).run(id);
    db.prepare(`INSERT OR IGNORE INTO ${deletionsTable} VALUES(?)`).run(id);
  }
  function merge(input,preview=false) {
    const incoming=checkBatch(input);
    return transaction(()=>{
      enabled();
      const report={upserts:0,deletions:0,conflicts:[]};
      const current=db.prepare(`SELECT * FROM ${currentMemoryView} WHERE id=?`);
      // Process removals before replacements that reuse a slot on the same day.
      incoming.sort((a,b)=>Number(Boolean(b.deleted))-Number(Boolean(a.deleted)));
      for (const row of incoming) {
        const existing=current.get(row.id);
        if (existing?.sensitive) invalid();
        if (db.prepare(`SELECT 1 FROM ${deletionsTable} WHERE id=?`).get(row.id)) continue;
        if (row.deleted) {
          report.deletions++;
          erase(row.id);
          continue;
        }
        validate(row);
        if (existing) {
          if (['kind','key','day','time','timezone'].some(k=>existing[k]!==row[k])) invalid();
          const prior=db.prepare(`SELECT version FROM ${versionsTable} WHERE id=? ORDER BY revision`).all(row.id);
          const common=Math.min(prior.length,row.revision);
          if (prior.slice(0,common).some((v,i)=>v.version!==row.versions[i])) {
            report.conflicts.push(row.id);
            continue;
          }
          if (existing.revision>=row.revision) continue;
        } else {
          const duplicate=db.prepare(`SELECT id FROM ${currentMemoryView} WHERE kind=? AND key=? AND day=?
            AND time IS ? AND (?!='event' OR value=?)`).get(row.kind,row.key,row.day,row.time,row.kind,JSON.stringify(row.value));
          if (duplicate) {
            report.conflicts.push(row.id);
            continue;
          }
        }
        for(let i=existing?.revision ?? 0;i<row.revision;i++)
          db.prepare(`INSERT INTO ${versionsTable} VALUES(?,?,?)`).run(row.id,i+1,row.versions[i]);
        db.prepare(`INSERT INTO ${memoriesTable}(id,revision,kind,key,value,day,time,timezone,source,sensitive,recorded_at)
          VALUES(?,?,?,?,?,?,?,?,'user_report',0,?)`).run(row.id,row.revision,row.kind,row.key,
            JSON.stringify(row.value),row.day,row.time,row.timezone,row.recorded_at);
        report.upserts++;
      }
      // Check the resulting response before commit, including the combined size limit.
      const records=snapshot();
      return { report, records };
    },preview);
  }
  return { snapshot:()=>transaction(snapshot), merge, erase, append, bind };
}
