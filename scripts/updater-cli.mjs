import {upgrade} from './worker-upgrade.mjs';
const [command,tag,approval,...extra]=process.argv.slice(2);
try {
  if(command!=='cloudflare'||extra.length||(approval&&approval!=='--yes')) throw Error();
  const request=fetch;
  const result=await upgrade(process.env,tag,approval==='--yes',request);
  console.log(JSON.stringify(result));
  if(['rolled_back','manual_recovery'].includes(result.status)) process.exitCode=2;
} catch (error) {
  const reason=error.safe ? error.message : 'Check the command, connectivity and asset verification';
  console.error(JSON.stringify({status:'stopped',reason}));
  process.exitCode=1;
}
