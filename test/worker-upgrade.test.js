import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {upgrade} from '../scripts/worker-upgrade.mjs';
import {createUpdates} from '../shared/updates.js';

const env={CLOUDFLARE_ACCOUNT_ID:'a'.repeat(32),CLOUDFLARE_API_TOKEN:'provider-test',OPENBAND_WORKER:'sample',
  OPENBAND_READ_TOKEN:'read-test',OPENBAND_MCP_URL:'https://sample.example.workers.dev/mcp'};
const tag='v0.1.5', base='https://github.com/openhd-labs/openband-mcp/releases/download/'+tag+'/';
function fixture(from,fault){
  const files={},sha256={},assets=[],writes=[];
  const sha=s=>createHash('sha256').update(s).digest('hex');
  function add(name,value){
    const s=typeof value==='string'?value:JSON.stringify(value);
    files[base+name]=s;
    sha256[name]=sha(s);
    assets.push({name,size:s.length,browser_download_url:base+name,digest:'sha256:'+sha(s)});
  }
  const runtime={compatibility_date:'2026-12-17',compatibility_flags:['nodejs_compat']};
  add('worker-metadata.json',{...runtime,main_module:'index.js',keep_bindings:['secret_text','plain_text','json'],bindings:[{name:'OPENBAND_DO',type:'inherit'}]});
  add('openband-worker-'+tag+'.js','worker');
  add('openband-updater.mjs','updater');
  add('release-manifest.json',{format:1,tag,sha256,migrations:fault==='migration'?['v2']:[],
    compatibility:{from:[from],storage_schema:1,rollback_supported:true,phone_reconfiguration_required:false,
      oauth_reauthorization_required:false,added_tools:['get_personal_baseline']}});
  let id='old';
  async function request(url,opt={}){
    const json=x=>Response.json(x);
    if(url.startsWith('https://api.github.com/')) return json({tag_name:tag,assets});
    if(url in files) return new Response(fault==='tamper'&&url.endsWith('.js')?'broken':files[url]);
    if(url.startsWith('https://api.cloudflare.com/')){
      assert.equal(opt.headers.Authorization,'Bearer provider-test');
      const cf=result=>json({success:true,result});
      if(url.endsWith('/subdomain')) return cf({subdomain:'example'});
      if(url.endsWith('/deployments')){
        if(opt.body){
          id=JSON.parse(opt.body).versions[0].version_id;
          writes.push(id);
        }
        return cf({deployments:[{versions:[{version_id:id,percentage:100}]}]});
      }
      if(url.endsWith('/versions?per_page=1')) return cf({items:[{id:fault==='staged'?'other':writes.length?'new':'old'}]});
      if(url.endsWith('/versions')){
        assert.equal(await opt.body.get('index.js').text(),'worker');
        assert(!JSON.stringify(await opt.body.get('metadata').text()).includes('Pacific'));
        writes.push('upload');
        if(fault==='concurrent') id='other';
        return cf({id:'new'});
      }
      const changed=url.endsWith('/new');
      const bindings=[{name:'OPENBAND_DO',namespace_id:changed&&fault==='storage'?'other':'same',type:'durable_object_namespace',class_name:'OpenBandDurableObject'},
        {name:'OPENBAND_TIMEZONE',type:'plain_text',text:changed&&fault==='timezone'?'UTC':'Pacific/Auckland'},
        {name:'OPENBAND_INGEST_TOKEN',type:'secret_text'},{name:'OPENBAND_READ_TOKEN',type:'secret_text'}];
      if(changed&&fault==='secret') bindings.pop();
      return cf({resources:{bindings,script_runtime:runtime}});
    }
    if(url.endsWith('/healthz')) return json({runtime:'cloudflare-workers'});
    assert.equal(url,env.OPENBAND_MCP_URL);
    assert.equal(opt.headers.Authorization,'Bearer read-test');
    const {id:rid,method,params}=JSON.parse(opt.body);
    const version=id==='new'?'0.1.5':from;
    const names=['get_openband_version',...(['0.1.1','0.1.2'].includes(version)?[]:['get_personal_baseline'])];
    const result=method==='initialize'?{serverInfo:{version},protocolVersion:'2025-03-26'}:
      method==='tools/list'?{tools:names.map(name=>({name}))}:
      {structuredContent:params.name==='get_openband_version'?{version,deployment:'cloudflare',
        health_memory:{access:fault==='grant'&&id==='new'?'write':'read'}}:{dimensions:[]}};
    return json({id:rid,result});
  }
  return {writes,request,run:(apply=true)=>upgrade(env,tag,apply,request,async()=>{})};
}
for(const version of ['0.1.1','0.1.2','0.1.3','0.1.4']) test('upgrade '+version,async()=>{
  const f=fixture(version);
  assert.equal((await f.run(false)).status,'planned');
  assert.deepEqual(f.writes,[]);
  assert.equal((await f.run()).status,'updated');
  assert.deepEqual(f.writes,['upload','new']);
});
for(const fault of ['staged','migration','tamper','storage','timezone','secret','concurrent']) test('block '+fault,async()=>{
  const f=fixture('0.1.1',fault);
  await assert.rejects(f.run());
  assert.deepEqual(f.writes,['staged','migration','tamper'].includes(fault)?[]:['upload']);
});
test('restore previous version after permission drift',async()=>{
  const f=fixture('0.1.4','grant');
  assert.equal((await f.run()).status,'rolled_back');
  assert.deepEqual(f.writes,['upload','new','old']);
});
test('no release traffic offline',async()=>{
  let requests=0;
  const p=await createUpdates({deployment:'cloudflare',offline:true,fetcher:()=>requests++}).instructions();
  assert.equal(p.status,'disabled');
  assert.equal(requests,0);
});
test('read-only plan reports pinned artifacts and compatibility',async()=>{
  const {releasePlan}=await import('../shared/release-plan.js');
  const f=fixture('0.1.3');
  const plan=await releasePlan(await (await f.request('https://api.github.com/releases/latest')).json(),'0.1.3',f.request);
  assert.equal(plan.status,'ready');
  assert.equal(plan.target,tag);
  assert.match(plan.artifacts.worker.sha256,/^[a-f0-9]{64}$/);
  assert.deepEqual(plan.migrations,[]);
  assert.deepEqual(f.writes,[]);
});
