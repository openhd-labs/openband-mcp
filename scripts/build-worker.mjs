import {mkdirSync,readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {build} from 'esbuild';
import {VERSION} from '../shared/updates.js';

const tag='v'+VERSION;
if(tag!=='v0.1.5'||process.env.GITHUB_REF_TYPE==='tag'&&process.env.GITHUB_REF_NAME!==tag)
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
  execFileSync('npm',['run','cf:dry-run','--','--outdir',tmp],{stdio:'inherit'});
  const js=readFileSync(join(tmp,'index.js'),'utf8').replace(/\/\/# sourceMappingURL=.*$/m,'');
  emit('openband-worker-'+tag+'.js',js);
} finally {rmSync(tmp,{recursive:true,force:true});}
const result=await build({entryPoints:['scripts/updater-cli.mjs'],bundle:true,write:false,format:'esm',platform:'node',target:'node22'});
emit('openband-updater.mjs',result.outputFiles[0].contents);
emit('worker-metadata.json',json({main_module:'index.js',compatibility_date:cfg.compatibility_date,
  compatibility_flags:cfg.compatibility_flags,keep_bindings:['secret_text','plain_text','json'],
  bindings:[{name:'OPENBAND_DO',type:'inherit'}]}));
emit('release-manifest.json',json({format:1,tag,sha256,migrations:[],
  preserve:['OPENBAND_DO','OPENBAND_READ_TOKEN','OPENBAND_INGEST_TOKEN','OPENBAND_TIMEZONE','all existing variables and secrets'],
  compatibility:{from:['0.1.1','0.1.2','0.1.3','0.1.4'],storage_schema:1,rollback_supported:true,
    phone_reconfiguration_required:false,oauth_reauthorization_required:false,minimum_phone_version:null,
    phone_protocol:'unchanged',skill_version:VERSION,skill_update_required:false,
    added_tools:['get_personal_baseline'],refresh_tools_from:['0.1.1','0.1.2']}}));
