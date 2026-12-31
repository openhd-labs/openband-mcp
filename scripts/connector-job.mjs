// This function is serialized into a Cloudflare Code Mode expression. It has no
// Node dependencies or token parameters. The connector supplies accountId and fetch.
export async function connectorJob(job,release) {
  const {worker,action,previous,next,namespace,prefix,count}=job;
  const check=(ok,msg)=>{if(!ok)throw Error(msg)};
  const sha=async b=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',b)),
    x=>x.toString(16).padStart(2,'0')).join('');
  const id=x=>typeof x==='string'&&/^[a-f0-9-]{32,36}$/i.test(x);
  check(id(accountId)&&typeof worker==='string'&&/^[a-z0-9][a-z0-9-]{0,62}$/.test(worker),'Invalid target');
  const origin='https://api.cloudflare.com/client/v4/accounts/'+accountId;
  const base=origin+'/workers/scripts/'+worker+'/';
  const cf=async(path,body)=>{
    const r=await fetch(base+path,{method:body?'POST':'GET',body,redirect:'error',
      headers:typeof body==='string'?{'Content-Type':'application/json'}:{}});
    check(r.ok,'Provider HTTP '+r.status);
    const data=await r.json();
    check(data.success,'Provider rejected operation');
    return data.result;
  };
  const active=async()=>{
    const d=(await cf('deployments')).deployments[0];
    check(d.versions.length===1&&d.versions[0].percentage===100&&id(d.versions[0].version_id),'Split or missing deployment');
    return d.versions[0].version_id;
  };
  const latest=async()=>(await cf('versions?per_page=1')).items[0].id;
  const endpoint='https://'+worker+'.'+(await (await fetch(origin+'/workers/subdomain',{redirect:'error'})).json()).result.subdomain+'.workers.dev/mcp';
  check(endpoint===job.endpoint,'Wrong MCP endpoint');
  const old=await active();
  const inspect=async version=>{
    const {bindings,script_runtime:runtime}=(await cf('versions/'+version)).resources;
    check(runtime.compatibility_date===release.meta.compatibility_date&&
      JSON.stringify(runtime.compatibility_flags)===JSON.stringify(release.meta.compatibility_flags),'Runtime changed');
    const store=bindings.find(b=>b.name==='OPENBAND_DO');
    check(store?.type==='durable_object_namespace'&&store.namespace_id&&store.class_name==='OpenBandDurableObject'
      &&(!store.script_name||store.script_name===worker),'Unexpected storage');
    for(const name of ['OPENBAND_READ_TOKEN','OPENBAND_INGEST_TOKEN'])
      check(bindings.some(b=>b.type==='secret_text'&&b.name===name),'Missing secret');
    check(bindings.every(b=>b===store||['plain_text','json','secret_text'].includes(b.type)),'Custom binding');
    return JSON.stringify(bindings.map(b=>b===store?[b.name,b.namespace_id]:[b.name,b.type,b.text,b.json])
      .sort((a,b)=>a[0].localeCompare(b[0])));
  };
  const deploy=version_id=>cf('deployments',JSON.stringify({strategy:'percentage',versions:[{version_id,percentage:100}]}));
  const inventory=await inspect(old);
  if(action==='rollback'){
    const history=(await cf('deployments')).deployments;
    check(id(previous)&&old===next&&history[0].versions[0].version_id===next&&history[1]?.versions.length===1&&
      history[1].versions[0].version_id===previous&&inventory===await inspect(previous)&&await active()===next,'Check history manually');
    await deploy(previous);
    return {status:'verify_restore',previous,next};
  }
  check(await latest()===old,'Staged version requires review');
  check(typeof FormData==='function'&&typeof Blob==='function'&&typeof crypto?.subtle?.digest==='function','Missing multipart or SHA-256 support');
  const direct=async()=>{
    const r=await fetch(release.url,{credentials:'omit',redirect:'follow'});
    check(r.ok,'Asset unavailable');
    const b=await r.arrayBuffer();
    check(await sha(b)===release.raw,'Worker checksum mismatch');
    return b;
  };
  const gzip=typeof DecompressionStream==='function'&&typeof atob==='function';
  if(action==='plan'){
    let remote=false;
    try {if(job.transport==='direct'){await direct();remote=true;}}catch{/* external network may be disabled */}
    return {status:remote||gzip?'planned':'unsupported',worker,endpoint,previous:old,tag:release.tag,
      direct:remote,gzip,bindings:JSON.parse(inventory).map(b=>b[0])};
  }
  check(action==='apply'&&previous===old&&job.target===release.tag&&release.from.includes(job.from),'Unapproved or stale plan');
  let bytes;
  if(job.transport==='direct') bytes=await direct();
  else {
    check(gzip,'Missing gzip support');
    let encoded=job.inline;
    if(job.transport==='kv'){
      check(id(namespace)&&/^ob-[a-f0-9]{24}$/.test(prefix)&&Number.isInteger(count)&&count>0&&count<=3,'Bad temporary keys');
      const chunks=await Promise.all(Array.from({length:count},async(_,i)=>{
        const r=await fetch(origin+'/storage/kv/namespaces/'+namespace+'/values/'+prefix+'-'+i,{redirect:'error'});
        check(r.ok,'Staged chunk unavailable');
        return r.text();
      }));
      encoded=chunks.join('')+(job.tail||'');
    } else check(job.transport==='inline','Bad transport');
    const zipped=Uint8Array.from(atob(encoded),ch=>ch.charCodeAt(0));
    check(await sha(zipped)===release.gzip,'Compressed digest mismatch');
    bytes=await new Response(new Blob([zipped]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    check(await sha(bytes)===release.raw,'Worker checksum mismatch');
  }
  const form=new FormData();
  form.set('metadata',new Blob([JSON.stringify(release.meta)],{type:'application/json'}),'metadata.json');
  form.set('index.js',new Blob([bytes],{type:'application/javascript+module'}),'index.js');
  check(await latest()===old&&await active()===old,'Concurrent change');
  const uploaded=(await cf('versions',form)).id;
  check(id(uploaded)&&uploaded!==old&&await inspect(uploaded)===inventory,'Binding change blocked');
  check(await latest()===uploaded&&await active()===old,'Concurrent change');
  await deploy(uploaded);
  return {status:'verify_with_openband_oauth',worker,previous:old,next:uploaded,tag:release.tag};
}
