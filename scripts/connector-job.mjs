// This function is serialized into a Cloudflare Code Mode expression. It has no
// Node dependencies or token parameters. The connector supplies accountId and fetch.
export async function connectorJob(job,release) {
  const {worker,action,previous,next,prefix,count}=job;
  const check=(ok,msg)=>{if(!ok)throw Error(msg)};
  const sha=async b=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',b)),
    x=>x.toString(16).padStart(2,'0')).join('');
  const id=x=>typeof x==='string'&&/^[a-f0-9-]{32,36}$/i.test(x);
  check(id(accountId)&&typeof worker==='string'&&/^[a-z0-9][a-z0-9-]{0,62}$/.test(worker),'Invalid target');
  const origin='https://api.cloudflare.com/client/v4/accounts/'+accountId;
  const base=origin+'/workers/scripts/'+worker+'/';
  const root=origin+'/storage/kv/namespaces';
  let namespace=job.namespace,cleanup=false,mutation=false,result;
  const request=async(url,method='GET',body)=>{
    const r=await fetch(url,{method,body,redirect:'manual',
      headers:typeof body==='string'&&method==='POST'?{'Content-Type':'application/json'}:{}});
    check(!r.redirected&&r.type!=='opaqueredirect'&&(r.status<300||r.status>=400),'Redirect blocked');
    return r;
  };
  const api=async(...args)=>{
    const r=await request(...args);
    check(r.ok,'Provider HTTP '+r.status);
    const data=await r.json();
    check(data.success,'Provider rejected operation');
    return data.result;
  };
  const cf=(path,body)=>api(base+path,body?'POST':'GET',body);
  const owns=async()=>{
    const ns=await api(root+'/'+namespace);
    return ns.id===namespace&&ns.title===prefix;
  };
  const run=async()=>{
    const active=async()=>{
      const d=(await cf('deployments')).deployments[0];
      check(d.versions.length===1&&d.versions[0].percentage===100&&id(d.versions[0].version_id),'Split or missing deployment');
      return d.versions[0].version_id;
    };
    const latest=async()=>(await cf('versions?per_page=1')).items[0].id;
    const endpoint='https://'+worker+'.'+(await api(origin+'/workers/subdomain')).subdomain+'.workers.dev/mcp';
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
      mutation=true;
      await deploy(previous);
      return {status:'verify_restore',previous,next};
    }
    check(await latest()===old,'Staged version requires review');
    check(typeof FormData==='function'&&typeof Blob==='function'&&typeof crypto?.subtle?.digest==='function','Missing multipart or SHA-256 support');
    const direct=async()=>{
      const r=await request(release.url);
      check(r.ok,'Asset unavailable');
      const b=await r.arrayBuffer();
      check(await sha(b)===release.raw,'Worker checksum mismatch');
      return b;
    };
    let gzip=false;
    try {
      new DecompressionStream('gzip');
      gzip=typeof atob==='function'&&typeof Response==='function'&&typeof Blob.prototype.stream==='function';
    }catch{}
    const probe=new FormData();
    probe.set('probe',new Blob(['ok']),'probe');
    check((await sha(new Uint8Array())).startsWith('e3b0c442'),'Digest unavailable');
    if(action==='plan'){
      return {status:gzip?'planned':'unsupported',worker,endpoint,previous:old,tag:release.tag,
        capabilities:{gzip,multipart:true,sha256:true,manual_redirect:true},bindings:JSON.parse(inventory).map(b=>b[0])};
    }
    check(['stage','apply'].includes(action)&&
      (previous===old||(!previous&&job.capture&&(job.part===0||job.transport!=='kv')))&&
      job.target===release.tag&&release.from.includes(job.from),'Unapproved or stale plan');
    if(job.transport==='kv'){
      check(gzip,'Missing gzip support');
      check(/^ob-[a-f0-9]{24}$/.test(prefix)&&Number.isInteger(count)&&count>0&&count<=2,'Bad temporary plan');
      if(job.autoKv&&action==='stage'&&job.part===0){
        check(!namespace,'Unexpected namespace');
        namespace=(await api(root,'POST',JSON.stringify({title:prefix}))).id;
        check(/^[a-f0-9]{32}$/.test(namespace),'Unexpected namespace ID');
        cleanup=true;
      }else{
        check(typeof namespace==='string'&&/^[a-f0-9]{32}$/.test(namespace),'Bind stage receipt first');
        if(job.autoKv){check(await owns(),'Namespace mismatch');cleanup=true;}
      }
      if(action==='stage'){
        check(Number.isInteger(job.part)&&job.part>=0&&job.part<count,'Invalid part');
        await api(root+'/'+namespace+'/values/'+prefix+'-'+job.part+'?expiration_ttl=900','PUT',job.chunk);
        cleanup=false;
        return {status:'staged',part:job.part,previous:old,namespace,prefix};
      }
    }
    check(action==='apply','Invalid action');
    let bytes;
    if(job.transport==='direct') bytes=await direct();
    else {
      check(gzip,'Missing gzip support');
      let encoded=job.inline;
      if(job.transport==='kv'){
        const chunks=await Promise.all(Array.from({length:count},async(_,i)=>{
          const r=await request(root+'/'+namespace+'/values/'+prefix+'-'+i);
          if(r.status===404)return null;
          check(r.ok,'Staged chunk unavailable');
          return r.text();
        }));
        if(chunks.includes(null)){
          cleanup=false;
          return {status:'retry_read',reason:'kv_propagation',next_step:'Retry execute.js after propagation before TTL expires',namespace,prefix};
        }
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
    mutation=true;
    const uploaded=(await cf('versions',form)).id;
    check(id(uploaded)&&uploaded!==old&&await inspect(uploaded)===inventory,'Binding change blocked');
    check(await latest()===uploaded&&await active()===old,'Concurrent change');
    await deploy(uploaded);
    return {status:'verify_with_openband_oauth',worker,previous:old,next:uploaded,tag:release.tag};
  };
  try {result=await run();}
  catch(error){
    const reason=error?.message;
    result={status:'stopped',reason:/^(Provider HTTP [0-9]{3}|Redirect blocked|Unapproved or stale plan|Concurrent change|Wrong MCP endpoint|Namespace mismatch|Binding change blocked|Compressed digest mismatch|Worker checksum mismatch|Missing gzip support|Bad temporary plan|Staged version requires review)$/.test(reason)?reason:'provider_or_runtime_error',
      next_step:mutation?'Inspect live deployment and staged versions. Do not replay.':'Review target, runtime and permissions before retrying.'};
  }
  if(cleanup){
    try {
      check(await owns(),'Namespace mismatch');
      await api(root+'/'+namespace,'DELETE');
      result.cleanup='deleted';
    } catch {
      Object.assign(result,{cleanup:'review',namespace,prefix});
    }
  }
  return result;
}
