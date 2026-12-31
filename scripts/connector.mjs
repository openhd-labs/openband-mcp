// Offline only. The connector owns both the account selection and authentication.
import {writeFileSync,readFileSync,mkdirSync,readdirSync} from 'node:fs';
import {randomBytes,createHash} from 'node:crypto';
import {join} from 'node:path';
import {connectorJob} from './connector-job.mjs';

const nsMarker='__OPENBAND_NAMESPACE_000000000__';
const versionMarker='__OPENBAND_PREVIOUS_VERSION_00000000__';
const size=code=>Buffer.byteLength(JSON.stringify({code}));
export function bind(code,receipt){
  if(receipt.status!=='staged'||receipt.part!==0||!/^ob-[a-f0-9]{24}$/.test(receipt.prefix)||
    !code.includes(JSON.stringify(receipt.prefix))||!/^[a-f0-9]{32}$/.test(receipt.namespace)||
    !/^[a-f0-9-]{32,36}$/.test(receipt.previous))throw Error('Invalid receipt');
  return code.replace(JSON.stringify(nsMarker),JSON.stringify(receipt.namespace))
    .replace(JSON.stringify(versionMarker),JSON.stringify(receipt.previous));
}
export function generate(input,release,zipped,limit=100000) {
  const job={...input};
  const wrap=config=>'async () => ('+connectorJob.toString()+')('+JSON.stringify(config)+','+JSON.stringify(release)+')';
  if(!Number.isSafeInteger(limit)||limit<2000)throw Error('Invalid budget');
  if(['plan','rollback'].includes(job.action)){
    const code=wrap(job);
    if(size(code)>limit)throw Error('Budget too small');
    return {'execute.js':code};
  }
  if(job.action==='upgrade'){job.action='apply';job.capture=true;}
  if(job.action!=='apply'||(!job.previous&&!job.capture)||!release.from.includes(job.from)||job.target!==release.tag||
    !/^[a-z0-9][a-z0-9-]{0,62}$/.test(job.worker)||!job.endpoint?.startsWith('https://'+job.worker+'.')||
    !['auto','direct','inline','kv'].includes(job.transport??'auto')) throw Error('Invalid upgrade');
  if(job.transport==='direct'){
    const code=wrap(job);
    if(size(code)>limit)throw Error('Budget too small');
    return {'execute.js':code};
  }
  if(createHash('sha256').update(zipped).digest('hex')!==release.gzip)throw Error('Compressed digest mismatch');
  const encoded=zipped.toString('base64');
  const code=wrap({...job,transport:'inline',inline:encoded});
  if(job.transport!=='kv'&&size(code)<=limit)return {'execute.js':code};
  if(job.transport==='inline')throw Error('inline_too_large');
  if(job.namespace!==undefined&&!/^[a-f0-9]{32}$/.test(job.namespace))throw Error('Invalid namespace');
  const prefix='ob-'+randomBytes(12).toString('hex');
  const base={...job,transport:'kv',prefix,autoKv:!job.namespace};
  const bound={...base,namespace:job.namespace||nsMarker,previous:job.previous||versionMarker};
  for(const count of [1,2]){
    const output={};
    let rest=encoded;
    for(let part=0;part<count;part++){
      const stage={...(part?bound:base),action:'stage',count,part,chunk:''};
      // Balance the arguments so small framing differences don't consume the budget.
      const capacity=Math.min(limit-size(wrap(stage)),Math.ceil(rest.length/(count+1-part))+128);
      if(capacity<=0)throw Error('Budget too small');
      output['stage-'+part+'.js']=wrap({...stage,chunk:rest.slice(0,capacity)});
      rest=rest.slice(capacity);
    }
    output['execute.js']=wrap({...bound,count,tail:rest});
    if(Object.values(output).every(c=>size(c)<=limit))return output;
  }
  throw Error('budget_exceeded');
}
export function main(release) {
  const [, ,config,dest,asset,limit]=process.argv;
  const read=path=>JSON.parse(readFileSync(path,'utf8'));
  try {
    if(config==='bind'){
      const receipt=read(asset);
      const ready=join(dest,'ready');
      const names=readdirSync(dest).filter(n=>['stage-1.js','execute.js'].includes(n));
      const files=names.map(n=>bind(readFileSync(join(dest,n),'utf8'),receipt));
      mkdirSync(ready,{mode:0o700});
      names.forEach((n,i)=>writeFileSync(join(ready,n),files[i],{mode:0o600}));
      console.log(JSON.stringify({status:'bound',files:names.sort().reverse()}));
      return;
    }
    const job=read(config);
    const keys=['worker','endpoint','action','from','target','previous','next','transport','namespace','platform'];
    if(Object.keys(job).some(k=>!keys.includes(k)||typeof job[k]!=='string'))throw Error('Unexpected job fields');
    const presets=new Map([['muse',100000],['claude',100000],['codex',100000]]);
    const budget=limit===undefined?(presets.get(job.platform)??100000):Number(limit);
    const files=generate(job,release,asset?readFileSync(asset):null,budget);
    mkdirSync(dest,{mode:0o700});
    for(const [name,code] of Object.entries(files))writeFileSync(join(dest,name),code,{mode:0o600});
    const calls=Object.keys(files).length,kv=calls>1,auto=kv&&!job.namespace;
    console.log(JSON.stringify({status:'planned',worker:job.worker,endpoint:job.endpoint,from:job.from,target:job.target,
      action:job.action,transport:kv?'kv':job.transport==='direct'?'direct':job.action==='plan'||job.action==='rollback'?null:'inline',
      temporary_namespace:auto?'create_and_delete':kv?'reuse_keep':null,budget,files:Object.keys(files),
      argument_bytes:Object.values(files).map(size),execute_calls:calls,
      provider_writes:job.action==='plan'?0:job.action==='rollback'?1:2+calls-1+(auto?2:0)}));
  }catch(e){
    const inline=e.message==='inline_too_large';
    console.log(JSON.stringify({status:inline?'retry_with_kv':'stopped',reason:inline?e.message:
      ['budget_exceeded','Compressed digest mismatch'].includes(e.message)?e.message:'invalid_job_or_files',
      next_step:inline?'Regenerate offline with auto before approval':'Check inputs, digest, fresh directory and connector budget'}));
    process.exitCode=1;
  }
}
