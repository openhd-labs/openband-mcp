import test from 'node:test';
import assert from 'node:assert/strict';
import {openCache} from '../shared/cache.js';
import {dayAt} from '../shared/schema.js';
import {fixedZone,zoneInfo} from '../shared/timezone.js';
import {createCacheAdapter} from '../shared/mcp-tools.js';
import {createOpenBandServer} from '../server/index.js';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openBandFetch as fetch} from '../shared/http-client.js';

test('auto, record fallback, fixed UTC, travel and historical clock preservation',async t=>{
  const cache=openCache(null);
  t.after(()=>cache.close());
  const bridge='phone';
  const auto=createCacheAdapter({cache,bridge});
  const fixed=createCacheAdapter({cache,bridge,timezone:'UTC'});
  assert.equal(fixedZone('auto'),null);
  assert.throws(()=>fixedZone('bad/zone'));
  assert.equal(zoneInfo(cache,bridge).timezone_source,'fallback');
  const record={id:'s1',kind:'sleep',timezone:'America/New_York',day:'2025-01-02',start:'2025-01-02T03:00:00Z',
    end:'2025-01-02T11:00:00Z',asleep_minutes:480,source:'wearable'};
  cache.ingest(bridge,{cursor:1,records:[record]});
  assert.equal(zoneInfo(cache,bridge).timezone_source,'record');
  cache.ingest(bridge,{timezone:'Pacific/Auckland',cursor:2,records:[]});
  const report=await auto.getPersonalBaseline({date:record.day});
  assert.equal(report.timezone,'Pacific/Auckland');
  assert.equal(report.metrics.bedtime.target_value,'22:00');
  assert.equal((await fixed.getPersonalBaseline()).timezone,'UTC');
  assert.equal(cache.latest(bridge,'sleep').timezone,record.timezone);
});

for(const mode of ['auto','UTC']) test('hosted memory and queries share '+mode+' without restart',async t=>{
  const dataDir=mkdtempSync(join(tmpdir(),'ob-zone-'));
  const app=createOpenBandServer({dataDir,readToken:'read-test',ingestToken:'ingest-test',defaultTimezone:mode});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await app.close();rmSync(dataDir,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+app.server.address().port;
  async function post(path,token,body){
    const r=await fetch(base+path,{method:'POST',headers:{Authorization:'Bearer '+token,
      'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify(body)});
    assert.equal(r.status,200);
    return r.json();
  }
  const call=async(name,args={})=>(await post('/mcp','read-test',{id:1,jsonrpc:'2.0',method:'tools/call',params:{name,arguments:args}})).result.structuredContent;
  for(const timezone of ['Pacific/Kiritimati','Pacific/Honolulu']){
    await post('/api/v1/sync','ingest-test',{bridge:'phone-test',cursor:1,timezone,records:[]});
    const expected=mode==='auto'?timezone:'UTC';
    const status=await call('get_health_context',{status_only:true});
    const data=await call('get_personal_baseline');
    assert.equal(status.timezone,expected);
    assert.equal(data.timezone,expected);
    assert.equal(data.day,dayAt(new Date(),expected));
    assert.equal(status.local_today,data.day);
  }
});

test('personal memory follows its own phone only and retains event zones',async t=>{
  const {createMemoryAccounts}=await import('../server/memory.js');
  const dataDir=mkdtempSync(join(tmpdir(),'ob-subject-'));
  const read='a'.repeat(40),second='b'.repeat(40);
  const accounts=createMemoryAccounts([{subject:'one',read},{subject:'two',read:second}],
    {dataDir,equal:(a,b)=>a===b});
  t.after(()=>{accounts.close();rmSync(dataDir,{recursive:true,force:true});});
  const {memory,cache}=accounts.resolve(read);
  const other=accounts.resolve(second);
  memory.configure('automatic',true);
  const original='America/Los_Angeles',day='2025-01-02';
  cache.ingest('phone-one',{timezone:original,records:[{day,kind:'heart_rate',id:'event-1',time:'2025-01-02T17:15:00Z',
    timezone:original,bpm:75,source:'wearable'}]});
  memory.save('event',{entries:[{key:'travel',value:'trip',day}]});
  cache.ingest('phone-one',{timezone:'Pacific/Auckland',records:[]});
  assert.equal(memory.statusInfo().timezone,'Pacific/Auckland');
  assert.equal(other.memory.statusInfo().timezone,'UTC');
  assert.equal(memory.query({start_date:day,end_date:day}).entries[0].timezone,original);
  const adapter=createCacheAdapter({cache,bridge:'phone-one'});
  assert.equal((await adapter.getHeartRateSamples({date:day,start_time:'09:00',end_time:'10:00'})).sample_count,1);
});
