import test from 'node:test';
import assert from 'node:assert/strict';
import {gzipSync} from 'node:zlib';
import {createHash, randomBytes} from 'node:crypto';
import {generate} from '../scripts/connector.mjs';

const sha=b=>createHash('sha256').update(b).digest('hex');
const raw=randomBytes(14000), zipped=gzipSync(raw);
const runtime={compatibility_date:'2026-12-17',compatibility_flags:['nodejs_compat']};
const release={tag:'v0.1.6',from:['0.1.5'],meta:{...runtime,bindings:[{name:'OPENBAND_DO',type:'inherit'}]},
  raw:sha(raw),gzip:sha(zipped),url:'https://github.com/example'};
const old='1'.repeat(32), next='2'.repeat(32);
const plan={worker:'test',endpoint:'https://test.example.workers.dev/mcp',action:'plan'};
const apply={...plan,previous:old,target:release.tag,action:'apply',from:'0.1.5',transport:'inline'};
function sandbox(fault){
  const writes=[],kv=new Map();
  let active=old,latest=old;
  async function request(url,opt={}){
    assert(!opt.headers?.Authorization);
    if(url===release.url) return new Response(fault==='bad'?Buffer.from('bad'):raw);
    assert(url.startsWith('https://api.cloudflare.com/client/v4/accounts/'+'a'.repeat(32)+'/'));
    const cf=result=>Response.json({success:true,result});
    const path=new URL(url).pathname;
    if(path.endsWith('/subdomain'))return cf({subdomain:'example'});
    if(path.includes('/values/')){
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
    let result;
    for(const code of Object.values(generate(config,release,zipped,limit))){
      const call=Function('fetch','accountId','return ('+code+')')(request,'a'.repeat(32));
      result=await call();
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
  const output=await f.run({...apply,transport,namespace:'f'.repeat(32)},transport==='kv'?11000:100000);
  assert.equal(output.status,'verify_with_openband_oauth');
  assert.deepEqual(f.writes,transport==='kv'?['kv','kv','upload',next]:['upload',next]);
  assert.equal((await f.run({...plan,previous:old,next,action:'rollback'})).status,'verify_restore');
  assert.equal(f.writes.at(-1),old);
});
test('no writes for stale plan, endpoint mismatch, transfer overflow or digest failure',async()=>{
  const f=sandbox('bad');
  await assert.rejects(f.run({...apply,previous:next}));
  await assert.rejects(f.run({...apply,endpoint:'https://other.example.workers.dev/mcp'}));
  await assert.rejects(f.run(apply,300));
  await assert.rejects(f.run({...apply,transport:'direct'}));
  assert.deepEqual(f.writes,[]);
});
test('config drift blocks activation',async()=>{
  const f=sandbox('drift');
  await assert.rejects(f.run(apply),/Binding change/);
  assert.deepEqual(f.writes,['upload']);
});
