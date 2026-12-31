// Shared by the read-only MCP and the external CLI. Never accept arbitrary asset URLs.
const repo = 'openhd-labs/openband-mcp';
const origin = 'https://github.com/' + repo + '/releases/download/';
export const checks = ['healthz','initialize','tools/list','get_openband_version','get_wearable_data_catalog'];
export async function verifiedAsset(file, fetcher=fetch) {
  const res=await fetcher(file.url,{signal:AbortSignal.timeout(20000),headers:{'User-Agent':'OpenBand-Updater/1'}});
  if(!res.ok) throw Error('Asset unavailable');
  const bytes=await res.arrayBuffer();
  const hex=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),v=>v.toString(16).padStart(2,'0')).join('');
  if(bytes.byteLength!==file.size || hex!==file.sha256) throw Error('Asset verification failed');
  return bytes;
}
export async function releasePlan(release,current,fetcher=fetch) {
  const tag=release.tag_name;
  if(!/^v\d+\.\d+\.\d+$/.test(tag)||release.draft||release.prerelease) throw Error('Stable release required');
  function asset(name) {
    const item=release.assets.find(a=>a.name===name);
    const url=origin+tag+'/'+name;
    if(!item || item.browser_download_url!==url || !/^sha256:[a-f0-9]{64}$/.test(item.digest)
      || !Number.isSafeInteger(item.size)||item.size<=0||item.size>10000000) throw Error('Invalid release metadata');
    return {url,sha256:item.digest.slice(7),size:item.size};
  }
  const manifest=asset('release-manifest.json');
  const data=JSON.parse(new TextDecoder().decode(await verifiedAsset(manifest,fetcher)));
  if(data.format!==1||data.tag!==tag) throw Error('Unexpected manifest');
  const artifacts={manifest};
  for(const [kind,name] of Object.entries({worker:'openband-worker-'+tag+'.js',metadata:'worker-metadata.json',updater:'openband-updater.mjs'})){
    artifacts[kind]=asset(name);
    if(data.sha256[name]!==artifacts[kind].sha256) throw Error('Inconsistent release');
  }
  if(data.upgrade_methods?.includes('cloudflare_connector')){
    for(const [key,name] of Object.entries({connector:'openband-connector.js',generator:'openband-connector.mjs',gzip:'openband-worker-'+tag+'.js.gz'})){
      artifacts[key]=asset(name);
      if(data.sha256[name]!==artifacts[key].sha256) throw Error('Inconsistent connector assets');
    }
  }
  const compatible=data.compatibility;
  const eligible=compatible?.from?.includes(current) && compatible.storage_schema===1
    && compatible.rollback_supported===true && data.migrations?.length===0
    && compatible.oauth_reauthorization_required===false && compatible.phone_reconfiguration_required===false;
  return {status:eligible?'ready':'manual_review',target:tag,artifacts,
    upgrade_methods:artifacts.connector ? ['cloudflare_connector','standalone_updater'] : ['standalone_updater'],
    ...(artifacts.connector && {connector:{provider_auth:'cloudflare_oauth',verification_auth:'openband_oauth',
      requires_exported_token:false,preferred_transport:'auto',max_kv_chunks:2,default_argument_bytes:100000,max_execute_calls:3,
      steps:['snapshot_openband','offline_plan','confirm_target_once','apply','verify_openband','rollback_if_needed']}}),
    preserve:data.preserve,migrations:data.migrations,compatibility:compatible,
    verification:checks,rollback:'Restore previous deployment version and verify. Storage is not reverted.'};
}
