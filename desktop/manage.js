import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, readlinkSync, renameSync,
  rmSync, symlinkSync, existsSync, chmodSync, realpathSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { RELEASES, USER_AGENT, VERSION, createUpdates, latest, newer, stableTag } from '../shared/updates.js';

const root = resolve(process.env.OPENBAND_INSTALL_DIR || join(homedir(),'.local','share','openband'));
const link = join(root,'current');
const versions = join(root,'versions');
const entry = 'desktop/openband.js';

export function desktopUpdates(directory, offline, automatic) {
  const path=join(directory,'release-cache.json');
  return {deployment:'local',offline,automatic,
    readCache() {
      try {
        const data=JSON.parse(readFileSync(path,'utf8'));
        if (data.version===VERSION && data.until<=Date.now()+86400000) return data;
      } catch { /* Missing or invalid cache */ }
      return {};
    },
    writeCache(data) {
      mkdirSync(directory,{recursive:true,mode:0o700});
      writeFileSync(path,JSON.stringify({...data,version:VERSION}),{mode:0o600});
    }};
}

function run(command,args,cwd) {
  const result=spawnSync(command,args,{cwd,stdio:'inherit'});
  if (result.status!==0) throw new Error(command+' failed. Active installation unchanged.');
}
function replaceLink(path,target) {
  const tmp=path+'.'+randomUUID();
  symlinkSync(target,tmp,'dir');
  renameSync(tmp,path);
}
function installedTag(path) {
  if (!lstatSync(path,{throwIfNoEntry:false})) return null;
  const tag=readlinkSync(path).split('/').at(-1);
  if (!stableTag(tag) || realpathSync(path)!==join(realpathSync(versions),tag)) throw new Error('Unexpected installation path.');
  return tag;
}

export async function manage(command, flags, fetcher=fetch) {
  if (flags.target && !stableTag(flags.target)) throw new Error('Use a stable vX.Y.Z tag.');
  if (flags.offline || flags['no-sync']) throw new Error('Update networking disabled in offline mode.');
  if (!flags.yes || flags.check) {
    return {...await createUpdates({fetcher,state:{}}).check(true),confirmation_required:true};
  }
  mkdirSync(versions,{recursive:true,mode:0o700});
  const lock=join(root,'.installing');
  mkdirSync(lock);
  const stage=join(root,'.stage-'+randomUUID());
  try {
    const old=installedTag(link);
    const previous=join(root,'previous');
    if (command==='update' && (!old || realpathSync(join(link,entry))!==realpathSync(join(import.meta.dirname,'openband.js'))))
      throw new Error('Source installation detected. Follow INSTALL.md to upgrade this deployment.');
    if (flags.rollback) {
      const target=installedTag(previous);
      if (!target || !old) throw new Error('No previous managed version.');
      run(process.execPath,[entry,'version'],join(versions,target));
      replaceLink(link,join(versions,target));
      replaceLink(previous,join(versions,old));
      return {status:'rolled_back',version:target};
    }
    const release=await latest(fetcher,15000);
    const tag=release.tag_name;
    if (flags.target && flags.target!==tag) throw new Error('Latest version changed. Review the release again.');
    if (old && !newer(tag.slice(1),old.slice(1))) return {status:'current',version:old,executable:join(link,entry)};
    if (old && !flags.target) throw new Error('Confirm the reviewed version with --target vX.Y.Z --yes.');
    const name='openband-mcp-'+tag+'.tar.gz';
    const asset=release.assets?.find(a=>a.name===name);
    if (!/^sha256:[a-f0-9]{64}$/.test(asset?.digest) || asset.size>16*1024*1024)
      throw new Error('Missing or invalid official asset metadata.');
    mkdirSync(stage);
    const res=await fetcher(RELEASES+'/download/'+tag+'/'+name,{headers:{'User-Agent':USER_AGENT},signal:AbortSignal.timeout(60000)});
    if (!res.ok) throw new Error('Release download failed.');
    const bytes=Buffer.from(await res.arrayBuffer());
    if (bytes.length!==asset.size || 'sha256:'+createHash('sha256').update(bytes).digest('hex')!==asset.digest)
      throw new Error('Release verification failed.');
    const file=join(stage,name);
    writeFileSync(file,bytes);
    const dest=join(stage,'app');
    mkdirSync(dest);
    run('tar',['-xzf',file,'--strip-components=1','-C',dest],stage);
    if ('v'+JSON.parse(readFileSync(join(dest,'package.json'))).version!==tag) throw new Error('Package version mismatch.');
    const target=join(versions,tag);
    if (!existsSync(target)) {
      run('npm',['ci','--omit=dev','--ignore-scripts','--no-audit','--no-fund'],dest);
      chmodSync(join(dest,entry),0o755);
      run(process.execPath,[entry,'status','--demo','--json'],dest);
      renameSync(dest,target);
    }
    run(process.execPath,[entry,'version'],target);
    if (old) replaceLink(previous,join(versions,old));
    replaceLink(link,target);
    return {status:'installed',version:tag,executable:join(link,entry),restart_mcp:true};
  } finally {
    rmSync(stage,{recursive:true,force:true});
    rmSync(lock,{recursive:true,force:true});
  }
}
