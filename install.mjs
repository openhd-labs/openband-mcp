import { manage } from './desktop/manage.js';
import { VERSION } from './shared/updates.js';
if (process.argv.length !== 3 || process.argv[2] !== '--yes') {
  console.log('After reviewing this release run node install.mjs --yes to install v'+VERSION);
} else {
  console.log(JSON.stringify(await manage('install',{yes:true,target:'v'+VERSION})));
}
