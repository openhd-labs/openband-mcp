import { USER_AGENT } from '../shared/updates.js';
import { openHealthMemory } from '../shared/health-memory.js';
import { checkBatch, maxSyncBytes } from '../shared/memory-sync.js';

export async function syncHealthMemory(directory, {
  url = process.env.OPENBAND_MEMORY_URL,
  subject = process.env.OPENBAND_MEMORY_SUBJECT,
  token = process.env.OPENBAND_MEMORY_SYNC_TOKEN,
  apply = false, timeout = 10000
} = {}) {
  if (!url || !subject || !token || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(subject))
    throw new Error('Set OPENBAND_MEMORY_URL, OPENBAND_MEMORY_SUBJECT and OPENBAND_MEMORY_SYNC_TOKEN.');
  const endpoint = new URL(url);
  const loopback = ['127.0.0.1','localhost','[::1]'].includes(endpoint.hostname);
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      !(endpoint.protocol==='https:' || (loopback && endpoint.protocol==='http:')))
    throw new Error('Use a trusted HTTPS server base URL without credentials or query parameters.');
  endpoint.pathname = endpoint.pathname.replace(/\/$/,'') + '/api/v1/memory-sync';
  endpoint.searchParams.set('subject',subject);
  async function exchange(rows) {
    const response = await fetch(endpoint,{
      method:rows ? 'POST' : 'GET', redirect:'error', signal:AbortSignal.timeout(timeout),
      headers:{'User-Agent':USER_AGENT,Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:rows ? JSON.stringify(rows) : undefined
    });
    if (!response.ok) throw new Error('Memory exchange failed (HTTP '+response.status+').');
    let length=0;
    const chunks=[];
    for await (const chunk of response.body) {
      length+=chunk.length;
      if(length>maxSyncBytes+512*1024) throw new Error('Memory response too large.');
      chunks.push(chunk);
    }
    let result;
    try { result=JSON.parse(Buffer.concat(chunks).toString()); }
    catch { throw new Error('Invalid memory response.'); }
    if (result?.subject!==subject) throw new Error('Unexpected memory account.');
    return checkBatch(result.records);
  }

  const memory=openHealthMemory(directory);
  try {
    const local=memory.sync.snapshot();
    const remote=await exchange();
    const before=memory.sync.merge(remote,true).report;
    const existing=new Map(remote.map(r=>[r.id,r]));
    const changes=local.filter(r=>{
      const prior=existing.get(r.id);
      if (!prior) return true;
      if (prior.deleted) return false;
      return r.deleted || r.revision>prior.revision;
    });
    const report={subject,server:endpoint.origin,preview:!apply,send:changes.length,
      receive:before.upserts,local_deletions:before.deletions,
      remote_deletions:changes.filter(r=>r.deleted).length,conflicts:before.conflicts};
    if (!apply || before.conflicts.length) return report;
    memory.sync.bind(endpoint.href);
    const updated=changes.length ? await exchange(changes) : remote;
    const after=memory.sync.merge(updated).report;
    return {...report, receive:after.upserts,local_deletions:after.deletions,conflicts:after.conflicts};
  } finally {
    memory.close();
  }
}
