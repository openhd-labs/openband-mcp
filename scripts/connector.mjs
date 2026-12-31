// Offline generator only. No OAuth tokens, network calls or environment lookups.
import {writeFileSync,readFileSync,mkdirSync} from 'node:fs';
import {randomBytes,createHash} from 'node:crypto';
import {join} from 'node:path';
import {connectorJob} from './connector-job.mjs';
export function generate(job,release,zipped,limit=110000) {
  const output={};
  const wrap=config=>'async () => ('+connectorJob.toString()+')('+JSON.stringify(config)+','+JSON.stringify(release)+')';
  if(job.action!=='apply'||job.transport==='direct') return {'execute.js':wrap(job)};
  if(createHash('sha256').update(zipped).digest('hex')!==release.gzip) throw Error('Compressed digest mismatch');
  const encoded=zipped.toString('base64');
  if(job.transport==='inline') {
    const code=wrap({...job,inline:encoded});
    if(Buffer.byteLength(code)>limit) throw Error('Inline size exceeds limit. Review transport before writing.');
    return {'execute.js':code};
  }
  if(job.transport!=='kv'||!/^[a-f0-9]{32}$/.test(job.namespace)||!Number.isSafeInteger(limit)||limit<2000) throw Error('Use an approved temporary namespace');
  const prefix='ob-'+randomBytes(12).toString('hex');
  // Carry the tail in the final deploy call instead of staging another KV value.
  const size=limit-400;
  const tailSize=limit-Buffer.byteLength(wrap({...job,prefix,count:1,tail:''}));
  if(tailSize<0) throw Error('Connector code exceeds limit');
  const count=Math.max(1,Math.ceil((encoded.length-tailSize)/size));
  if(count>3) throw Error('More than three staged writes required. Stop for review.');
  for(let i=0;i<count;i++){
    const path='/storage/kv/namespaces/'+job.namespace+'/values/'+prefix+'-'+i+'?expiration_ttl=900';
    output['stage-'+i+'.js']='async () => { const r=await fetch("https://api.cloudflare.com/client/v4/accounts/"+accountId+'+
      JSON.stringify(path)+',{method:"PUT",redirect:"error",body:'+JSON.stringify(encoded.slice(i*size,(i+1)*size))+
      '});if(!r.ok)throw Error("Staging failed");return {staged:'+i+'}}';
  }
  output['execute.js']=wrap({...job,prefix,count,tail:encoded.slice(count*size)});
  if(Object.values(output).some(code=>Buffer.byteLength(code)>limit)) throw Error('Connector argument too large');
  return output;
}
export function main(release) {
  const [, ,config,dest,asset,limit]=process.argv;
  const job=JSON.parse(readFileSync(config,'utf8'));
  const keys=['worker','endpoint','action','from','target','previous','next','transport','namespace'];
  if(Object.keys(job).some(k=>!keys.includes(k)||typeof job[k]!=='string')) throw Error('Unexpected job fields');
  const files=generate(job,release,asset?readFileSync(asset):null,limit?Number(limit):undefined);
  mkdirSync(dest,{mode:0o700});
  for(const [name,code] of Object.entries(files))writeFileSync(join(dest,name),code,{mode:0o600});
  console.log(JSON.stringify({action:job.action,files:Object.keys(files),writes:job.action==='plan'?0:Object.keys(files).length}));
}
