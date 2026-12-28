import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createOpenBandServer } from '../server/index.js';
import { VERSION } from '../shared/updates.js';

test('local demo, offline stdio and HTTP expose the expected features', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'openband-test-'));
  const env={...process.env,OPENBAND_DATA_DIR:dir,OPENBAND_UPDATE_CHECK:'false'};
  const cli=join(import.meta.dirname,'../desktop/openband.js');
  const version=execFileSync(process.execPath,[cli,'version'],{env,encoding:'utf8'}).trim();
  assert.equal(version,VERSION);
  const brief=execFileSync(process.execPath,[cli,'brief','--demo','--markdown'],{env,encoding:'utf8'});
  assert.match(brief,/synthetic/);
  const app=createOpenBandServer({dataDir:join(dir,'server'),readToken:'read-demo',ingestToken:'ingest-demo',seedDemo:true});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await app.close();rmSync(dir,{recursive:true,force:true});});
  const url=new URL('http://127.0.0.1:'+app.server.address().port+'/mcp');
  for(const [deployment,transport] of [
    ['local',new StdioClientTransport({command:process.execPath,args:[cli,'mcp','--local','--offline'],env})],
    ['docker',new StreamableHTTPClientTransport(url,{requestInit:{headers:{Authorization:'Bearer read-demo'}}})]
  ]) {
    const client=new Client({name:'smoke-test',version:'1'});
    await client.connect(transport);
    try {
      const names=(await client.listTools()).tools.map(x=>x.name);
      assert(names.includes('get_health_context'));
      if (deployment === 'docker') {
        assert.equal(names.length,23);
        const denied = await client.callTool({name:'health_memory_settings',arguments:{mode:'automatic',confirmed:true}});
        assert.equal(denied.isError,true);
      }
      const call=async name=>(await client.callTool({name,arguments:{}})).structuredContent;
      assert.equal((await call('get_openband_version')).deployment,deployment);
      assert(await call('get_wearable_data_catalog'));
    } finally {await client.close();}
  }
});
