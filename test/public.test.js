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
import { USER_AGENT, VERSION } from '../shared/updates.js';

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
    ['docker',new StreamableHTTPClientTransport(url,{requestInit:{headers:{'User-Agent':USER_AGENT,Authorization:'Bearer read-demo'}}})]
  ]) {
    const client=new Client({name:'smoke-test',version:'1'});
    await client.connect(transport);
    try {
      const names=(await client.listTools()).tools.map(x=>x.name);
      assert(names.includes('get_health_context'));
      if (deployment === 'docker') {
        assert.equal(names.length,24);
        const denied = await client.callTool({name:'health_memory_settings',arguments:{mode:'automatic',confirmed:true}});
        assert.equal(denied.isError,true);
      }
      const call=async name=>(await client.callTool({name,arguments:{}})).structuredContent;
      assert.equal((await call('get_openband_version')).deployment,deployment);
      assert(await call('get_wearable_data_catalog'));
      const personal=await call('get_personal_baseline');
      assert.equal(Object.keys(personal.metrics).length,8);
      assert.deepEqual(personal.metrics,(await call('get_morning_brief')).personal_baseline.metrics);
      assert.deepEqual(personal.data_sources,deployment==='docker'?['synthetic']:[]);
    } finally {await client.close();}
  }
});

test('remote client identifies itself and distinguishes edge rejection from an application 403', async()=>{
  const {createRemoteClient}=await import('../desktop/remote.js');
  const failures=['error code: 1010','{"error":"Forbidden"}'];
  const client=createRemoteClient({url:'https://service.example.org',token:'dummy',
    fetchImpl:async (_,options)=>{
      assert.equal(options.headers['User-Agent'],'OpenBand/'+VERSION);
      return new Response(failures.shift(),{status:403});
    }});
  await assert.rejects(client.healthz(),{code:'CLOUDFLARE_1010'});
  await assert.rejects(client.status(),{code:'FORBIDDEN'});
});

test('personal MCP smoke script sends a named User-Agent throughout the handshake', async t=>{
  const {execFile,spawnSync}=await import('node:child_process');
  if (spawnSync('python3',['--version']).status!==0) return t.skip('Python 3 required');
  const {promisify}=await import('node:util');
  const app=createOpenBandServer({dataDir:null,readToken:'probe-test',ingestToken:'probe-ingest'});
  const agents=[];
  app.server.on('request',req=>agents.push(req.headers['user-agent']));
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  t.after(()=>app.close());
  const {stdout}=await promisify(execFile)('python3',[join(import.meta.dirname,'../scripts/check-mcp.py')],{
    env:{...process.env,OPENBAND_MCP_URL:'http://127.0.0.1:'+app.server.address().port+'/mcp',
      OPENBAND_READ_TOKEN:'probe-test',OPENBAND_EXPECT_VERSION:VERSION}});
  assert.equal(JSON.parse(stdout).result,'PASS');
  assert.deepEqual(agents,Array(4).fill('OpenBand-MCP-Client/1.0'));
  assert(!stdout.includes('probe-test'));
});

test('Muse CLI registers both callback URLs and completes read-only PKCE using client_secret_post', async t=>{
  const {openBandFetch}=await import('../shared/http-client.js');
  const {createHash,randomBytes}=await import('node:crypto');
  const {execFile}=await import('node:child_process');
  const {promisify}=await import('node:util');
  const readToken=randomBytes(32).toString('hex');
  const app=createOpenBandServer({dataDir:null,readToken,ingestToken:'test-ingest'});
  const registrations=[];
  app.server.on('request',req=>{
    if (req.url==='/oauth/register') registrations.push([req.headers['user-agent'],Boolean(req.headers.authorization)]);
  });
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  t.after(()=>app.close());
  const origin='http://127.0.0.1:'+app.server.address().port;
  const {stdout}=await promisify(execFile)(process.execPath,[
    join(import.meta.dirname,'../desktop/openband.js'),'remote','register-muse','--url',origin+'/mcp','--json'
  ],{env:{...process.env,OPENBAND_TOKEN:'must-not-be-sent'}});
  const {client_id,client_secret,scope,token_endpoint_auth_method}=JSON.parse(stdout);
  assert.deepEqual(registrations,[[USER_AGENT,false]]);
  assert.equal(scope,'openband:read openband:memory:read');
  assert.equal(token_endpoint_auth_method,'client_secret_post');
  assert(client_id && client_secret);
  for (const redirect_uri of ['https://agent.meta.ai/api/hatch/oauth/callback','https://muse.ai/api/hatch/oauth/callback']) {
    const code_verifier=randomBytes(48).toString('base64url');
    const params={client_id,redirect_uri,scope,response_type:'code',code_challenge_method:'S256',
      code_challenge:createHash('sha256').update(code_verifier).digest('base64url')};
    const page=await openBandFetch(origin+'/oauth/authorize?'+new URLSearchParams(params));
    assert.match(await page.text(),/autocapitalize="off" spellcheck="false"/);
    const approve=await openBandFetch(origin+'/oauth/authorize',{method:'POST',redirect:'manual',
      body:new URLSearchParams({...params,decision:'approve',passcode:' \n'+readToken+'\r\n '})});
    assert.equal(approve.status,302);
    const location=new URL(approve.headers.get('location'));
    assert.equal(location.origin+location.pathname,redirect_uri);
    const response=await openBandFetch(origin+'/oauth/token',{method:'POST',
      body:new URLSearchParams({client_id,client_secret,redirect_uri,code_verifier,
        grant_type:'authorization_code',code:location.searchParams.get('code')})});
    assert.equal(response.status,200);
    const token=await response.json();
    assert.equal(token.scope,scope);
    const result=await openBandFetch(origin+'/mcp',{method:'POST',
      headers:{Authorization:'Bearer '+token.access_token,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',method:'tools/list',params:{},id:1})});
    assert.equal((await result.json()).result.tools.length,24);
  }
});
