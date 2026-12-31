import { releasePlan } from './release-plan.js';
// Release discovery is read-only. No commands or release notes are executed here.
export const VERSION = '0.1.7';
export const USER_AGENT = 'OpenBand/' + VERSION;
export const REPOSITORY = 'openhd-labs/openband-mcp';
export const API = 'https://api.github.com/repos/' + REPOSITORY + '/releases/latest';
export const RELEASES = 'https://github.com/' + REPOSITORY + '/releases';
export const UPDATE_TOOLS = ['get_openband_version','check_for_updates','get_update_instructions'];
const day = 86400000;
const cache = new Map();

export function stableTag(tag) {
  return typeof tag === 'string' && /^v(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/.test(tag);
}
export function newer(version, installed = VERSION) {
  const b = installed.split('.').map(Number);
  for (const [i,n] of version.split('.').map(Number).entries()) {
    if (n !== b[i]) return n > b[i];
  }
  return false;
}
export async function latest(fetcher = fetch, timeout = 5000) {
  const res = await fetcher(API, { headers:{'User-Agent':USER_AGENT,Accept:'application/vnd.github+json'},
    redirect:'manual', signal:AbortSignal.timeout(timeout) });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error('Release lookup failed: HTTP ' + res.status);
  }
  const release = await res.json();
  if (!stableTag(release.tag_name) || release.draft || release.prerelease) throw new Error('Invalid stable release');
  return release;
}

// Discovery only. The installer always requires the API asset metadata and digest.
async function discover(fetcher, timeout) {
  try {
    return (await latest(fetcher, timeout)).tag_name;
  } catch {
    const response = await fetcher(RELEASES + '/latest', {
      headers: {'User-Agent': USER_AGENT},
      redirect: 'manual', signal: AbortSignal.timeout(timeout)
    });
    const location = response.headers.get('location');
    await response.body?.cancel();
    const prefix = RELEASES + '/tag/';
    if (![301,302,303,307,308].includes(response.status) || !location?.startsWith(prefix))
      throw new Error('Invalid GitHub release redirect');
    const tag = location.slice(prefix.length);
    if (!stableTag(tag)) throw new Error('Invalid stable tag');
    return tag;
  }
}

export function createUpdates({ deployment='local', automatic=false, offline=false,
  healthMemory, fetcher=fetch, now=Date.now, state, readCache, writeCache } = {}) {
  if (!state) {
    if (!cache.has(deployment)) cache.set(deployment,{});
    state=cache.get(deployment);
  }
  const info = {version:VERSION,deployment,automatic_checks:automatic && !offline,offline};
  async function check(manual=false) {
    if (offline || (!manual && !automatic)) return {...info,status:'disabled'};
    if (!state.result && readCache) Object.assign(state,readCache());
    if (!manual && state.until>now() && state.result) return {...info,...state.result};
    if (!state.pending) state.pending=(async()=>{
      try {
        const tag=await discover(fetcher,manual ? 5000 : 1800);
        const version=tag.slice(1);
        state.result={status:newer(version)?'available':'current',latest:version,
          details:RELEASES+'/tag/'+tag,checked_at:new Date(now()).toISOString()};
        state.until=now()+day;
      } catch {
        state.result={status:'unavailable'};
        state.until=now()+3600000;
      }
      try { writeCache?.({until:state.until,result:state.result}); } catch { /* advisory */ }
      return {...info,...state.result};
    })().finally(()=>{state.pending=null;});
    return state.pending;
  }
  async function decorate(content) {
    if (!automatic || offline) return content;
    const result=await check();
    if (result.status!=='available') return content;
    return {...content,openband_update:{...result,requires_confirmation:true}};
  }
  async function instructions() {
    const action = {
      local:'After confirmation run openband update --target vX.Y.Z --yes from a managed installation. Restart your MCP client. For source installs follow INSTALL.md.',
      docker:'Ask the operator to back up the data volume, stage the stable release and run docker compose up -d --build openband-server from server/ outside MCP.',
      cloudflare:'Prefer Cloudflare OAuth Code Mode and verify with the existing OpenBand OAuth connection. Review UPDATE.md and approve the exact Worker and tag once. Do not request exported tokens. Use the standalone updater only with private operator credentials.'
    }[deployment];
    const base={...info,action,requires_confirmation:true,releases:RELEASES};
    if(deployment==='cloudflare') base.guide='https://github.com/'+REPOSITORY+'/blob/main/UPDATE.md';
    if(offline) return {...base,status:'disabled'};
    try {
      const release=await latest(fetcher);
      const target=release.tag_name;
      if(!newer(target.slice(1))) return {...base,target,status:'current'};
      if(deployment!=='cloudflare') return {...base,target,status:'available'};
      try { return {...base,...await releasePlan(release,VERSION,fetcher)}; }
      catch { return {...base,target,status:'manual_review'}; }
    } catch { return {...base,status:'unavailable'}; }
  }
  function register(server) {
    for (const [name,description,fn] of [
      [UPDATE_TOOLS[0],'Report installed version and deployment without network access.',()=>healthMemory ? {...info,health_memory:healthMemory} : info],
      [UPDATE_TOOLS[1],'Check the official GitHub stable release, including a link to details. Never installs.',()=>check(true)],
      [UPDATE_TOOLS[2],'Describe the update procedure for this deployment. Does not run it.',instructions]
    ]) server.registerTool(name,{description,inputSchema:{},annotations:{readOnlyHint:true,openWorldHint:name!==UPDATE_TOOLS[0]}},
      async()=>{const result=await fn();return {structuredContent:result,content:[{type:'text',text:JSON.stringify(result)}]};});
  }
  return {check,decorate,register,instructions};
}
