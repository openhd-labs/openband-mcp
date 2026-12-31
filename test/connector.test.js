import test from 'node:test';
import assert from 'node:assert/strict';
import {gzipSync} from 'node:zlib';
import {createHash, randomBytes} from 'node:crypto';
import {generate,bind} from '../scripts/connector.mjs';

const sha=b=>createHash('sha256').update(b).digest('hex');
const raw=randomBytes(14000), zipped=gzipSync(raw);
const runtime={compatibility_date:'2026-12-17',compatibility_flags:['nodejs_compat']};
const release={tag:'v0.1.7',from:['0.1.6'],meta:{...runtime,bindings:[{name:'OPENBAND_DO',type:'inherit'}]},
  raw:sha(raw),gzip:sha(zipped),url:'https://github.com/example'};
const old='1'.repeat(32), next='2'.repeat(32);
const plan={worker:'test',endpoint:'https://test.example.workers.dev/mcp',action:'plan'};
const apply={...plan,previous:old,target:release.tag,action:'apply',from:'0.1.6',transport:'inline'};
function sandbox(fault){
  const writes=[],kv=new Map();
  let active=old,latest=old,title;
  const ns='9'.repeat(32);
  async function request(url,opt={}){
    assert.equal(opt.redirect,'manual');
    assert(!opt.headers?.Authorization);
    if(fault==='redirect')return new Response(null,{status:307});
    if(url===release.url) return new Response(fault==='bad'?Buffer.from('bad'):raw);
    assert(url.startsWith('https://api.cloudflare.com/client/v4/accounts/'+'a'.repeat(32)+'/'));
    const cf=result=>Response.json({success:true,result});
    const path=new URL(url).pathname;
    if(path.endsWith('/subdomain'))return cf({subdomain:'example'});
    if(path.endsWith('/namespaces')){
      assert.equal(opt.method,'POST');
      title=JSON.parse(opt.body).title;
      writes.push('create');
      return cf({id:ns,title});
    }
    if(path.endsWith('/'+ns)){
      if(opt.method==='DELETE')writes.push('delete');
      return cf({id:ns,title:fault==='foreign'?'foreign':title});
    }
    if(path.includes('/values/')){
      if(opt.method!=='PUT'&&fault==='slow')return new Response(null,{status:404});
      if(opt.method==='PUT'){assert(url.endsWith('expiration_ttl=900'));kv.set(path,opt.body);writes.push('kv');return cf(null);}
      return new Response(kv.get(path));
    }
    if(path.endsWith('/deployments')){
      if(opt.body){
        active=JSON.parse(opt.body).versions[0].version_id;
        writes.push(active);
      }
      return cf({deployments:[active,old].map(id=>({versions:[{version_id:id,percentage:100}]}))});
    }
    if(path.endsWith('/versions')){
      if(opt.method!=='POST')return cf({items:[{id:latest}]});
      assert.equal(sha(Buffer.from(await opt.body.get('index.js').arrayBuffer())),sha(raw));
      assert.deepEqual(JSON.parse(await opt.body.get('metadata').text()),release.meta);
      latest=next;writes.push('upload');
      return cf({id:next});
    }
    return cf({resources:{script_runtime:runtime,bindings:[
      {name:'OPENBAND_DO',type:'durable_object_namespace',class_name:'OpenBandDurableObject',namespace_id:'same'},
      {name:'OPENBAND_READ_TOKEN',type:'secret_text'},{name:'OPENBAND_INGEST_TOKEN',type:'secret_text'},
      {name:'PRIVATE',type:'plain_text',text:fault==='drift'&&path.endsWith(next)?'changed':'never-return-this'}]}});
  }
  // Evaluate only our own generated expression with a test provider in place of network access.
  async function run(config,limit){
    let result,receipt;
    for(const code of Object.values(generate(config,release,zipped,limit))){
      const ready=receipt?bind(code,receipt):code;
      assert(Buffer.byteLength(JSON.stringify({code:ready}))<=(limit||100000));
      const call=Function('fetch','accountId','return ('+ready+')')(request,'a'.repeat(32));
      result=await call();
      if(result.status==='staged')receipt??=result;
      else if(result.status==='stopped')return result;
      assert(!JSON.stringify(result).includes('never-return-this'));
    }
    return result;
  }
  return {run,writes};
}
for(const transport of ['inline','kv','direct'])test('OAuth Code Mode '+transport+' and guarded rollback',async()=>{
  const f=sandbox();
  assert.equal((await f.run(plan)).previous,old);
  assert.deepEqual(f.writes,[]);
  const output=await f.run({...apply,transport,namespace:'f'.repeat(32)},transport==='kv'?22000:100000);
  assert.equal(output.status,'verify_with_openband_oauth');
  assert.deepEqual(f.writes,transport==='kv'?['kv','upload',next]:['upload',next]);
  assert.equal((await f.run({...plan,previous:old,next,action:'rollback'})).status,'verify_restore');
  assert.equal(f.writes.at(-1),old);
});
test('no writes for stale plan, endpoint mismatch, transfer overflow or digest failure',async()=>{
  const f=sandbox('bad');
  assert.equal((await f.run({...apply,previous:next})).status,'stopped');
  assert.equal((await f.run({...apply,endpoint:'https://test.other.workers.dev/mcp'})).status,'stopped');
  await assert.rejects(f.run(apply,300));
  assert.equal((await f.run({...apply,transport:'direct'})).status,'stopped');
  assert.deepEqual(f.writes,[]);
});
test('config drift blocks activation',async()=>{
  const f=sandbox('drift');
  assert.match((await f.run(apply)).reason,/Binding change/);
  assert.deepEqual(f.writes,['upload']);
});
const upgrade={...plan,action:'upgrade',target:release.tag,from:'0.1.6',platform:'muse'};
test('preselect transport, bind receipt and clean up only our own namespace',async()=>{
  const f=sandbox();
  const output=await f.run(upgrade,22000);
  assert.equal(output.cleanup,'deleted');
  assert.deepEqual(f.writes,['create','kv','upload',next,'delete']);
  const foreign=sandbox('foreign');
  assert.equal((await foreign.run(upgrade,22000)).status,'stopped');
  assert.deepEqual(foreign.writes,['create','kv']);
  const lag=sandbox('slow');
  assert.equal((await lag.run(upgrade,22000)).status,'retry_read');
  assert.deepEqual(lag.writes,['create','kv']);
  const redirect=sandbox('redirect');
  assert.equal((await redirect.run(upgrade)).reason,'Redirect blocked');
  assert.deepEqual(redirect.writes,[]);
});
test('Muse budget includes escaped code and caps calls before any network access',()=>{
  const large=randomBytes(160000);
  const files=generate(upgrade,{...release,gzip:sha(large)},large);
  assert.deepEqual(Object.keys(files),['stage-0.js','stage-1.js','execute.js']);
  for(const code of Object.values(files))assert(Buffer.byteLength(JSON.stringify({code}))<=100000);
  assert.throws(()=>generate(upgrade,{...release,gzip:sha(large)},large,50000),/budget_exceeded/);
  assert.throws(()=>bind(files['execute.js'],{}),/Invalid receipt/);
});
