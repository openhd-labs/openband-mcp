import {mkdirSync,readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {build,transform} from 'esbuild';
import {gzipSync} from 'node:zlib';
import {connectorJob} from './connector-job.mjs';
import {VERSION} from '../shared/updates.js';

const tag='v'+VERSION;
if(tag!=='v0.1.7'||process.env.GITHUB_REF_TYPE==='tag'&&process.env.GITHUB_REF_NAME!==tag)
  throw Error('Review the compatibility matrix for this release');
const dest=resolve(process.argv[2]||'dist');
mkdirSync(dest,{recursive:true});
const tmp=mkdtempSync(join(tmpdir(),'openband-build-'));
const cfg=JSON.parse(readFileSync('cloudflare/wrangler.jsonc','utf8'));
if(cfg.migrations.length!==1||cfg.migrations[0].tag!=='v1') throw Error('Review storage migration');
const sha256={};
function emit(name,bytes) {
  writeFileSync(join(dest,name),bytes);
  sha256[name]=createHash('sha256').update(bytes).digest('hex');
}
const json=x=>JSON.stringify(x,null,2)+'\n';
try {
  execFileSync('npm',['run','cf:dry-run','--','--minify','--outdir',tmp],{stdio:'inherit'});
  const js=readFileSync(join(tmp,'index.js'),'utf8').replace(/\/\/# sourceMappingURL=.*$/m,'');
  emit('openband-worker-'+tag+'.js',js);
  emit('openband-worker-'+tag+'.js.gz',gzipSync(js,{level:9}));
} finally {rmSync(tmp,{recursive:true,force:true});}
const result=await build({entryPoints:['scripts/updater-cli.mjs'],bundle:true,write:false,format:'esm',platform:'node',target:'node22'});
emit('openband-updater.mjs',result.outputFiles[0].contents);
const meta={main_module:'index.js',compatibility_date:cfg.compatibility_date,
  compatibility_flags:cfg.compatibility_flags,keep_bindings:['secret_text','plain_text','json'],
  bindings:[{name:'OPENBAND_DO',type:'inherit'}]};
emit('worker-metadata.json',json(meta));
const from=['0.1.1','0.1.2','0.1.3','0.1.4','0.1.5','0.1.6'];
const name='openband-worker-'+tag+'.js';
const pinned={tag,meta,from,raw:sha256[name],gzip:sha256[name+'.gz'],
  url:'https://github.com/openhd-labs/openband-mcp/releases/download/'+tag+'/'+name};
const compact=(await transform(connectorJob.toString(),{minify:true,target:'es2022'})).code.trim();
const connector=await build({stdin:{contents:"import {main} from './scripts/connector.mjs';main("+JSON.stringify(pinned)+");",resolveDir:process.cwd()},
  bundle:true,write:false,format:'esm',platform:'node',target:'node22',minify:true});
emit('openband-connector.mjs',connector.outputFiles[0].contents);
const config={action:'plan',worker:'WORKER',endpoint:'https://WORKER.SUBDOMAIN.workers.dev/mcp',
  previous:'PREVIOUS_VERSION_ID',from:'SOURCE_VERSION',target:tag,transport:'inline',inline:'GZIP_BASE64'};
emit('openband-connector.js','async () => ('+compact+')('+JSON.stringify(config)+','+JSON.stringify(pinned)+')');
emit('release-manifest.json',json({format:1,tag,sha256,migrations:[],
  preserve:['OPENBAND_DO','OPENBAND_READ_TOKEN','OPENBAND_INGEST_TOKEN','OPENBAND_TIMEZONE','all existing variables and secrets'],
  upgrade_methods:['cloudflare_connector','standalone_updater'],
  connector:{authorization:['cloudflare_oauth','openband_oauth'],requires_exported_token:false,
    transports:['inline_gzip','approved_temporary_kv'],max_kv_chunks:2,default_argument_bytes:100000,max_execute_calls:3,offline_plan:true},
  compatibility:{from,storage_schema:1,rollback_supported:true,
    phone_reconfiguration_required:false,oauth_reauthorization_required:false,minimum_phone_version:null,
    phone_protocol:'unchanged',skill_version:VERSION,skill_update_required:false,
    added_tools:['get_personal_baseline'],refresh_tools_from:['0.1.1','0.1.2']}}));
