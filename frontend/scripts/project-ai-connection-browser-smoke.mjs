// Actual component in a real headful browser; HTTP and account boundaries are
// fixtures. This proves candidate rendering, not a deployed owner setup.
import {validateConfig} from '../../scripts/wabi-project-mcp.mjs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright';
const root=fileURLToPath(new URL('../',import.meta.url));
// Screenshots go to a temporary directory so a normal run leaves the tree clean. Set
// WABI_UPDATE_SCREENSHOT_EVIDENCE=1 to overwrite the tracked evidence under docs/testing/screenshots.
const evidence=fileURLToPath(new URL('../../docs/testing/screenshots/2026-09-30-codex-test/',import.meta.url));
const out=process.env.WABI_UPDATE_SCREENSHOT_EVIDENCE==='1'?evidence:(await mkdtemp(tmpdir()+'/wabi-connect-screens-'))+'/';
console.log(`Screenshots: ${out}`);
const scratch=await mkdtemp(tmpdir()+'/wabi-connect-browser-');
// ProjectAIConnection renews a stale sign-in through $lib/api/authRefresh before the password step, and that
// module links against the names below as well. The fixture token is not a JWT and there is no refresh token,
// so the renewal ends without a request and never replaces or clears the token.
const renewalAuth='export const authSessionGeneration=()=>0;export const getPersistedRefreshToken=()=>null;export const getRememberedWebAuthPair=()=>null;export const setAuthToken=()=>{};export const clearAuthToken=()=>{};export const persistRememberedAuthAfterRefresh=()=>{};';
const renewalServer='export const normalizeServerUrl=value=>{const text=String(value||"").trim();if(!text)return null;try{const url=new URL(/^https?:[/][/]/i.test(text)?text:"https://"+text);if(url.protocol!=="http:"&&url.protocol!=="https:")return null;return url.origin+(url.pathname==="/"?"":url.pathname.replace(/[/]+$/,""));}catch{return null;}};';
const server=await createServer({root,configFile:false,resolve:{alias:{$lib:root+'src/lib'}},server:{host:'127.0.0.1',port:0,fs:{allow:[root]}},plugins:[svelte({configFile:false}),{
 name:'connection-fixtures',enforce:'pre',resolveId(id,importer){
  if(id==='$app/environment')return '\0connect-environment';
  const resolved=id.startsWith('.')&&importer?fileURLToPath(new URL(id,`file://${importer}`)):id;
  const entry=resolved.replace(root+'src/lib/','$lib/').replace(/\.ts$/,'');
  if(entry==='$lib/authSession')return '\0connect-auth';
  if(entry==='$lib/serverUrl')return '\0connect-server';
  if(entry==='$lib/presenceIdentity')return '\0connect-owner';
 },load(id){
  if(id==='\0connect-environment')return 'export const browser=true;export const dev=true;export const building=false;';
  if(id==='\0connect-auth')return 'const listeners=new Set(); window.__resetAuth=()=>{window.__token="changed";for(const fn of listeners)fn()}; export const getAuthToken=()=>window.__token||"fixture-owner-token"; export const onAuthSessionCleared=fn=>{listeners.add(fn);return()=>listeners.delete(fn)};'+renewalAuth;
  if(id==='\0connect-server')return 'export const getServerUrl=()=>location.origin;'+renewalServer;
  if(id==='\0connect-owner')return 'import {writable} from "svelte/store"; export const currentUser=writable({highestRole:"owner"});';
 },configureServer(vite){vite.middlewares.use((req,res,next)=>{if(req.url!=='/__project_ai_connect')return next();res.setHeader('Content-Type','text/html');res.end('<!doctype html><html><head><title>Wabi AI connection candidate</title><style>body{margin:0;padding:24px;background:#13151d;color:#f0f1f7;font:16px system-ui}#harness{max-width:900px;margin:auto}</style></head><body><div id="harness"></div><script type="module" src="/test/project-ai-connection-browser-harness.ts"></script></body></html>')})}
}]});
let browser;
const requests=[];
try{
 await server.listen();await mkdir(out,{recursive:true});browser=await chromium.launch({headless:process.env.WABI_HEADLESS==='1',...(process.env.WABI_BROWSER_EXECUTABLE?{executablePath:process.env.WABI_BROWSER_EXECUTABLE}:{})});
 const page=await browser.newPage({viewport:{width:1100,height:950},acceptDownloads:true});page.setDefaultTimeout(6500);const errors=[];page.on('pageerror',e=>errors.push(e.message));
 // Only the server's /api/ paths: source modules such as src/lib/api/stepup.ts also contain /api/.
 await page.route(url=>url.pathname.startsWith('/api/'),async route=>{const req=route.request(),path=new URL(req.url()).pathname;requests.push({path,method:req.method(),body:req.method()==='POST'?req.postDataJSON():null,stepup:req.headers()['x-stepup-token']??null});
  await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(path.endsWith('/create')?{botUserId:3190,botToken:'fixture-private-bot-token'}:path==='/api/auth/stepup'?{stepupToken:'fixture-stepup'}:{})});
 });
 await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__project_ai_connect`);
 await page.getByRole('button',{name:/Connect AI/}).click();
 await page.getByRole('combobox').selectOption('codex');
 await page.getByLabel('Connection name').fill('Ronin design chat');
 await page.getByText('Computer and workspace (optional)',{exact:true}).click();
 await page.getByLabel('Computer',{exact:true}).fill('dotRonin');await page.getByLabel('Local workspace',{exact:true}).fill('/home/operator/wabi');
 const create=page.getByRole('button',{name:'Create Project connection'});assert.equal(await create.isDisabled(),true);
 await page.getByRole('checkbox').check();await page.getByLabel(/Your password/).fill('fixture-owner-password');await create.click();
 await page.getByRole('status').filter({hasText:'Project access granted'}).waitFor();
 assert.deepEqual(requests.filter(r=>r.method==='POST').map(r=>r.path),['/api/auth/stepup','/api/bot/create','/api/bot/project-access']);
 const grant=requests.find(r=>r.path==='/api/bot/project-access');assert.equal(grant.body.channelId,'ch_test');assert.equal(grant.body.allow,true);
 assert.equal(requests.find(r=>r.path==='/api/bot/create').stepup,'fixture-stepup');assert.equal(grant.stepup,'fixture-stepup');
 assert.equal(await page.getByLabel(/Your password/).count(),0);
 assert.equal(await page.getByText('Existing chat using Project tools',{exact:true}).count(),1);
 assert.equal(await page.getByText('dotRonin',{exact:true}).count(),1);
 const pending=page.waitForEvent('download');await page.getByRole('button',{name:'Download connection file'}).click();const download=await pending;const file=scratch+'/connection.json';await download.saveAs(file);const connection=JSON.parse(await readFile(file,'utf8'));
 assert.equal(connection.runtime.harness,'codex');assert.equal(connection.runtime.mode,'existing_harness');assert.equal(connection.runtime.computer,'dotRonin');assert.equal(connection.botToken,'fixture-private-bot-token');
 assert(!await page.locator('body').innerText().then(text=>text.includes('fixture-private-bot-token')));
 await page.getByRole('button',{name:'Check Project access'}).click();await page.getByRole('status').filter({hasText:'read access checked'}).waitFor();
 assert.equal(requests.filter(r=>r.method==='GET').length,2);
 assert.match(await page.locator('pre').innerText(),/^wabi-project-helper sync codex "\$HOME\/Downloads\/wabi-[a-f0-9]{12}\.json" [a-f0-9]{64}$/);
 await page.getByLabel('Full path to the downloaded file').fill("/tmp/owner's files/wabi.json");
 assert.ok((await page.locator('pre').innerText()).includes("owner'\\''s files"));
 await page.screenshot({path:out+'connection-desktop.png',fullPage:true});
 await page.setViewportSize({width:390,height:844});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
 await page.screenshot({path:out+'connection-mobile.png',fullPage:true});
 await page.getByRole('button',{name:'Revoke this connection'}).click();await create.waitFor();assert.equal(requests.at(-1).path,'/api/bot/disable');assert.equal(requests.at(-1).stepup,null);
 assert.equal(await page.getByLabel(/Your password/).inputValue(),'');
 await page.getByRole('combobox').selectOption('generic');
 await page.getByRole('checkbox').check();await page.getByLabel(/Your password/).fill('fixture-owner-password');await create.click();await page.getByRole('status').waitFor();
 const download2=page.waitForEvent('download');
 await page.getByRole('button',{name:'Download connection file'}).click();
 await (await download2).saveAs(file);
 const generic=JSON.parse(await readFile(file,'utf8'));
 assert.equal(validateConfig(generic).runtime,null);assert.equal(generic.runtime,undefined);assert.equal(generic.botToken,connection.botToken);
 await page.getByLabel('Full path to the downloaded file').fill('/tmp/my assistant/wabi.json');
 await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>window.__setup=text}}));
 await page.getByRole('button',{name:'Copy setup'}).click();
 const copied=await page.evaluate(()=>window.__setup);
 assert.ok(!copied.includes(generic.botToken));
 assert.deepEqual(Object.values(JSON.parse(copied).mcpServers)[0].args,['mcp','--connection','/tmp/my assistant/wabi.json']);
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
 await page.evaluate(()=>window.__resetAuth());await create.waitFor();assert.equal(await page.getByRole('button',{name:'Download connection file'}).count(),0);
 assert.deepEqual(errors,[]);
 console.log(JSON.stringify({passed:true,checks:['generic MCP config without secret','quoted Codex path','explicit harness and existing-chat mode','consent and scoped grant','downloaded runtime labels and private credential','read access distinguished from online chat','revoke','account-change clears connection','desktop/mobile rendering without horizontal overflow'],limits:['fixture HTTP/account boundaries','not deployed','no command forwarding or worker launch']}));
}finally{await browser?.close();await server.close();await rm(scratch,{recursive:true,force:true});}
