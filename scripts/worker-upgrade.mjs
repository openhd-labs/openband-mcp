import {isDeepStrictEqual} from 'node:util';
import {releasePlan,verifiedAsset} from '../shared/release-plan.js';

function requireState(ok,message) {
  if(!ok) throw Object.assign(Error(message),{safe:true});
}
function inventory(resources,meta,worker) {
  const {bindings,script_runtime:runtime}=resources;
  requireState(runtime.compatibility_date===meta.compatibility_date &&
    isDeepStrictEqual(runtime.compatibility_flags,meta.compatibility_flags),'Custom runtime requires review');
  const allowed=new Set(['plain_text','secret_text','json']);
  const store=bindings.find(b=>b.name==='OPENBAND_DO');
  requireState(store?.type==='durable_object_namespace' && store.namespace_id &&
    (!store.script_name||store.script_name===worker) && store.class_name==='OpenBandDurableObject' &&
    bindings.every(b=>b===store||allowed.has(b.type)), 'Unsupported binding or storage');
  for(const name of ['OPENBAND_READ_TOKEN','OPENBAND_INGEST_TOKEN'])
    requireState(bindings.some(b=>b.type==='secret_text'&&b.name===name),'Required secrets missing');
  return bindings.map(b=>b===store?{name:b.name,namespace:b.namespace_id}:b)
    .sort((a,b)=>a.name.localeCompare(b.name));
}

export async function probe(url,token,request=fetch) {
  const headers={'User-Agent':'OpenBand-Updater/1'};
  const health=await request(url+'/healthz',{headers,redirect:'error',signal:AbortSignal.timeout(6000)});
  requireState(health.ok&&(await health.json()).runtime==='cloudflare-workers','Unexpected service');
  Object.assign(headers,{Authorization:'Bearer '+token,Accept:'application/json, text/event-stream','Content-Type':'application/json'});
  let id=0;
  async function rpc(method,params={},notification=false) {
    const body=JSON.stringify({jsonrpc:'2.0',method,params,...(!notification&&{id:++id})});
    const r=await request(url+'/mcp',{method:'POST',body,headers,redirect:'error',signal:AbortSignal.timeout(8000)});
    requireState(r.ok,'MCP request rejected');
    if(notification) return;
    const reply=await r.json();
    requireState(reply.id===id&&reply.result&&!reply.result.isError,'MCP verification failed');
    return reply.result;
  }
  const init=await rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'OpenBand-Updater',version:'1'}});
  headers['MCP-Protocol-Version']=init.protocolVersion;
  await rpc('notifications/initialized',{},true);
  const names=(await rpc('tools/list')).tools.map(t=>t.name).sort();
  const call=async name=>(await rpc('tools/call',{name,arguments:{}})).structuredContent;
  const info=await call('get_openband_version');
  requireState(info.deployment==='cloudflare'&&info.version===init.serverInfo.version&&info.health_memory,'Wrong deployment');
  const catalog=await call('get_wearable_data_catalog');
  requireState(Array.isArray(catalog.dimensions),'Invalid catalog');
  return {version:info.version,names,memory:info.health_memory,automatic:info.automatic_checks};
}

export async function upgrade(env,tag,apply=false,request=fetch,wait=ms=>new Promise(r=>setTimeout(r,ms))) {
  const {CLOUDFLARE_ACCOUNT_ID:account,CLOUDFLARE_API_TOKEN:key,OPENBAND_WORKER:worker,OPENBAND_READ_TOKEN:read}=env;
  requireState(/^[a-f0-9]{32}$/.test(account)&&typeof worker==='string'&&/^[a-z0-9][a-z0-9-]{0,62}$/.test(worker)
    &&key&&read&&key!==read&&/^v\d+\.\d+\.\d+$/.test(tag),'Invalid target or missing private credentials');
  const api='https://api.cloudflare.com/client/v4/accounts/'+account+'/workers/';
  const base='scripts/'+worker+'/';
  async function cf(path,body) {
    const headers={Authorization:'Bearer '+key,'User-Agent':'OpenBand-Updater/1'};
    if(typeof body==='string') headers['Content-Type']='application/json';
    const res=await request(api+path,{headers,body,method:body?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(20000)});
    requireState(res.ok,'Provider rejected HTTP '+res.status+' on '+path.split('/').at(-1));
    const data=await res.json();
    requireState(data.success,'Provider failure');
    return data.result;
  }
  const sub=(await cf('subdomain')).subdomain;
  requireState(typeof sub==='string'&&/^[a-z0-9-]+$/.test(sub),'Invalid subdomain');
  const url='https://'+worker+'.'+sub+'.workers.dev';
  requireState(env.OPENBAND_MCP_URL===url+'/mcp','Confirm the exact workers.dev endpoint');
  const active=async()=>{
    const d=(await cf(base+'deployments')).deployments[0];
    requireState(d.versions.length===1&&d.versions[0].percentage===100,'Split deployment requires review');
    return d.versions[0].version_id;
  };
  const old=await active();
  // The scripts API inherits from the latest upload, including unpublished versions.
  async function checkSource(){
    const latest=(await cf(base+'versions?per_page=1')).items?.[0]?.id;
    requireState(latest===old && await active()===old,'Newer staged version or concurrent deployment');
  }
  await checkSource();
  const before=await probe(url,read,request);
  if('v'+before.version===tag) return {status:'current',tag};
  const release=await request('https://api.github.com/repos/openhd-labs/openband-mcp/releases/tags/'+tag,
    {headers:{'User-Agent':'OpenBand-Updater/1'},redirect:'error',signal:AbortSignal.timeout(15000)});
  requireState(release.ok,'Release unavailable');
  const data=await release.json();
  requireState(data.tag_name===tag,'Wrong release');
  const plan=await releasePlan(data,before.version,request);
  requireState(plan.status==='ready','Manual upgrade required');
  const meta=JSON.parse(new TextDecoder().decode(await verifiedAsset(plan.artifacts.metadata,request)));
  requireState(meta.main_module==='index.js'&&!meta.migrations&&meta.bindings.length===1&&
    meta.bindings[0].name==='OPENBAND_DO'&&meta.bindings[0].type==='inherit'&&
    isDeepStrictEqual(meta.keep_bindings,['secret_text','plain_text','json']),'Unsafe metadata');
  const inspect=async id=>inventory((await cf(base+'versions/'+id)).resources,meta,worker);
  const original=await inspect(old);
  const summary={worker,from:before.version,tag,previous:old,bindings:original.map(b=>b.name)};
  if(!apply) return {...summary,status:'planned',verification:plan.verification};
  const bytes=await verifiedAsset(plan.artifacts.worker,request);
  const form=new FormData();
  form.set('metadata',new Blob([JSON.stringify(meta)],{type:'application/json'}),'metadata.json');
  form.set(meta.main_module,new Blob([bytes],{type:'application/javascript+module'}),meta.main_module);
  await checkSource();
  const next=(await cf(base+'versions',form)).id;
  requireState(next&&next!==old&&isDeepStrictEqual(original,await inspect(next)),'Binding change blocked');
  const deploy=id=>cf(base+'deployments',JSON.stringify({strategy:'percentage',versions:[{version_id:id,percentage:100}]}));
  async function verify(id,expected,names){
    for(const ms of [0,1500,3500,7000,12000]){
      if(ms) await wait(ms);
      try {
        if(await active()!==id) continue;
        const now=await probe(url,read,request);
        if(now.version===expected&&isDeepStrictEqual(now.names,names)&&isDeepStrictEqual(now.memory,before.memory)
          &&now.automatic===before.automatic) return true;
      } catch { /* allow propagation */ }
    }
    return false;
  }
  const names=[...new Set([...before.names,...plan.compatibility.added_tools])].sort();
  requireState((await cf(base+'versions?per_page=1')).items?.[0]?.id===next &&
    await active()===old,'Concurrent deployment blocked');
  try {
    await deploy(next);
    if(await verify(next,tag.slice(1),names)) return {...summary,status:'updated',tools:names.length};
  } catch { /* reconcile ambiguous POST failures before restoring */ }
  try {
    if(await active()===next){
      await deploy(old);
      if(await verify(old,before.version,before.names)) return {...summary,status:'rolled_back'};
    }
  } catch { /* never overwrite an unknown deployment */ }
  return {...summary,status:'manual_recovery'};
}
