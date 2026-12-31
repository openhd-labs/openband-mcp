import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createOpenBandMcpServer } from '../shared/mcp-tools.js';
import { API, VERSION, createUpdates, newer } from '../shared/updates.js';

test('stable releases, disabled checks, cooldown, offline and graceful failures',async()=>{
  let calls=0,clock=0;
  const fetcher=async url=>{
    assert.equal(url,API);
    calls++;
    return Response.json({tag_name:'v99.10.0'});
  };
  assert(newer('0.10.0','0.9.0'));
  assert(!newer(VERSION));
  const disabled=createUpdates({fetcher,state:{}});
  assert.equal((await disabled.check()).status,'disabled');
  assert.equal((await createUpdates({offline:true,fetcher}).check(true)).status,'disabled');
  assert.equal(calls,0);
  const updates=createUpdates({automatic:true,fetcher,state:{},now:()=>clock});
  const [a,b]=await Promise.all([updates.decorate({count:42}),updates.decorate({count:43})]);
  assert.equal(a.openband_update.latest,'99.10.0');
  assert.equal(b.count,43);
  await updates.check();
  assert.equal(calls,1);
  clock+=86400001;
  await updates.check();
  assert.equal(calls,2);
  for (const bad of [async()=>{throw Error()},async()=>Response.json({tag_name:'v1.1.1-rc'})])
    assert.deepEqual(await createUpdates({automatic:true,fetcher:bad,state:{}}).decorate({n:4}),{n:4});
});

test('MCP attaches an advisory and returns deployment-specific instructions',async()=>{
  for (const deployment of ['local','docker','cloudflare']) {
    const server=createOpenBandMcpServer({getDailySummary:async()=>({samples:5})},{updates:{
      deployment,automatic:true,state:{},fetcher:async()=>Response.json({tag_name:'v99.0.0'})
    }});
    const client=new Client({name:'release-test',version:'1'});
    const [a,b]=InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(a),server.connect(b)]);
    try {
      const call=async name=>(await client.callTool({name,arguments:{}})).structuredContent;
      assert.equal((await call('get_openband_version')).version,VERSION);
      assert.equal((await call('check_for_updates')).status,'available');
      assert.equal((await call('get_daily_summary')).openband_update.requires_confirmation,true);
      const info=await call('get_update_instructions');
      assert.equal(info.deployment,deployment);
      assert.equal(info.action.includes('openband update'),deployment==='local');
    } finally { await client.close(); await server.close(); }
  }
});

test('managed install verifies bytes, reuses versions, switches and rolls back',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'openband-release-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  process.env.OPENBAND_INSTALL_DIR=join(dir,'install');
  const {manage}=await import('../desktop/manage.js');
  const source=join(dir,'source');
  mkdirSync(join(source,'desktop'),{recursive:true});
  mkdirSync(join(source,'shared'));
  for(const file of ['desktop/manage.js','shared/updates.js','shared/release-plan.js'])
    writeFileSync(join(source,file),readFileSync(new URL('../'+file,import.meta.url)));
  let tag='v1.0.0',data,corrupt=false;
  function prepare() {
    const pkg={name:'test-app',type:'module',version:tag.slice(1)};
    writeFileSync(join(source,'package.json'),JSON.stringify(pkg));
    writeFileSync(join(source,'package-lock.json'),JSON.stringify({...pkg,lockfileVersion:3,packages:{'':pkg}}));
    writeFileSync(join(source,'desktop/openband.js'),'console.log("ok")');
    data=execFileSync('tar',['-czf','-','-C',dir,'source']);
  }
  const fetcher=async (url,options)=>{
    assert.equal(options.headers['User-Agent'],'OpenBand/'+VERSION);
    return url===API ? Response.json({tag_name:tag,assets:[{
    name:'openband-mcp-'+tag+'.tar.gz',size:data.length,
    digest:'sha256:'+createHash('sha256').update(data).digest('hex')
  }]}) : new Response(corrupt ? Buffer.from('bad') : data);
  };
  prepare();
  const opts={yes:true,target:tag};
  assert.equal((await manage('install',opts,fetcher)).status,'installed');
  assert.equal((await manage('install',opts,fetcher)).status,'current');
  const path=join(dir,'install/current');
  const first=await import(join(path,'desktop/manage.js'));
  tag='v1.1.0';
  prepare();
  corrupt=true;
  await assert.rejects(first.manage('update',{yes:true,target:tag},fetcher),/verification/);
  assert(readlinkSync(path).endsWith('/v1.0.0'));
  corrupt=false;
  await first.manage('update',{yes:true,target:tag},fetcher);
  assert(readlinkSync(path).endsWith('/v1.1.0'));
  const second=await import(join(dir,'install/versions/v1.1.0/desktop/manage.js'));
  await second.manage('update',{yes:true,rollback:true},fetcher);
  assert(readlinkSync(path).endsWith('/v1.0.0'));
});

test('Workers recover from API throttling using only the official stable redirect',async()=>{
  const base='https://github.com/openhd-labs/openband-mcp/releases';
  for (const [location,status] of [
    [base+'/tag/v99.0.0','available'], [base+'/tag/v'+VERSION,'current'],
    [base+'/tag/v5.0.0-beta','unavailable'], ['https://example.org/tag/v1.0.0','unavailable']
  ]) {
    const fetcher=async (url,options)=>{
      assert.equal(options.redirect,'manual');
      if (url===API) return new Response(null,{status:429});
      assert.equal(url,base+'/latest');
      return new Response(null,{status:302,headers:{location}});
    };
    const updates=createUpdates({deployment:'cloudflare',fetcher,state:{}});
    assert.equal((await updates.check(true)).status,status);
  }
});
