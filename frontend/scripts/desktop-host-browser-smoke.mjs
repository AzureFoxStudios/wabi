// Headful rendering of the real /host and /join route components and real
// account/server stores. Native commands and HTTP are synthetic boundaries.
// This does NOT certify a packaged app, Authority, networking or disk recovery.
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { appPage, createServer } from './browser-check-setup.mjs';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = await mkdtemp('/tmp/wabi-desktop-host-ui-');
const report = { boundary: 'Real Svelte host/join routes + server/account stores; SYNTHETIC native and HTTP. No packaged/native/Authority/backup/network acceptance.', assertions: [], commands: [], screenshots: [], pageErrors: [], requests: [] };
let vite, browser, page, origin;
let failStart = false, joinSetup = false;
let lanAddresses = ['http://192.168.1.25:43129'];
/** The way in from another house: the address and the key an invitation brings, and whether there is one right now. */
const DOOR={address:'tc'+'Ab1_-'.repeat(20),port:3003,key:'cd'.repeat(32)};
const FAR=`wabi://join#invite=${'ab'.repeat(32)}&door=${DOOR.address}&at=3003&key=${DOOR.key}`;
let farWorks=true;
/** The tunnels the app's native part opened, newest last, and what went wrong on the way. */
const tunnels=[];
let addressTries=0, deafOwnDoor=0, deafVisit=0, deadWays=0;
/** Whether an owner has private access on, which is a choice of its own in Admin. */
let privateAccess=true;
let invitationGate;
let inviteExpiresAtOverride;
/** The owner's list, as the server on this computer keeps it. */
const grants=[];
/** As if somebody had it already: the next "Invite a friend" makes a new one. */
const givenAway=()=>page.evaluate(()=>localStorage.removeItem('wabi.host.invitations.v1'));
const fresh = () => ({ running:false, ready:false, setupRequired:null, localUrl:null, sharing:'local', byItself:false, error:null, dataDirectory:'/synthetic/Wabi/community', logDirectory:'/synthetic/Wabi/logs', backupIds:[], binaryAvailable:true, buildRevision:'synthetic-ui-fixture', testBuild:true, communityName:null, hasCommunity:false, serverId:null });
let host = fresh();
let lastAccount;
let owned = false;
/** A start that goes on until somebody stops it, as the first one after an update can. */
let slowStart = null;
/** The place is opening by itself at the start of the app, and goes on until somebody stops it. */
let slowBegin = null;
/** A stop waits until a backup is copied. */
let stopWaitsFor = null;
let stopArrives = () => {};
/** The app refuses the next stop. */
let refuseStop = false;
/** What the app says after a stop that needed force. */
let forcedStop = null;
let refuseOwner = false, wrongPassword = false;
let firstQr;
/** Who has an account on this computer's own place, as its server says it. */
let accounts=[{userId:42,username:'fixture-owner'}];
const bots=new Set();
const keychain = new Map();
/** The ports that were kept for a place, and whose invitation the place behind the computer's own way knows. */
const keptPlaces=[];let knowsInvitation=true;
/** What the place in the other house says about itself. */
let farFace={brandName:'Far friends'};
const account = { accessToken:'synthetic-access-not-a-credential', refreshToken:'synthetic-refresh-not-a-credential', user:{id:42,username:'fixture-owner'} };
async function native(name, args) {
  // Do not write owner passwords or invitation secrets into the report.
  report.commands.push({name, keys:Object.keys(args || {})});
  if(name === 'get_platform') return 'linux';
  if(name === 'secure_auth_get') return keychain.get(args.serverScope) ?? null;
  if(name === 'secure_auth_set') { keychain.set(args.serverScope,{accessToken:args.accessToken,refreshToken:args.refreshToken});return null; }
  if(name === 'secure_auth_delete') { keychain.delete(args.serverScope);return null; }
  if(name === 'host_status') { if(slowBegin){await new Promise(stopped=>{slowBegin=stopped;});slowBegin=null;} return {...host}; }
  if(name === 'host_lan_addresses') return [...lanAddresses];
  if(slowStart && ['host_start','host_restart','host_sharing','host_backup'].includes(name)) { await new Promise(stopped=>{slowStart=stopped;});slowStart=null;
    // The copy is done by then: the app answers with it, and the community stays closed.
    if(name === 'host_backup') { host.backupIds=['stopped-fixture'];host.error=forcedStop;return {...host}; }
    throw new Error('Stopped while it was starting. The data is kept.'); }
  if(name === 'host_start' || name === 'host_restart') {
    if(failStart) { host.error='Port is already in use. Close the other application and retry; your data is preserved.'; throw new Error(host.error); }
    host={...host,running:true,ready:true,hasCommunity:true,localUrl:'http://127.0.0.1:43129',setupRequired:!owned,error:null,serverId:'synthetic-stable-identity'};
  } else if(name === 'host_account') {
    if(wrongPassword) throw new Error('Invalid username or password');
    if(args.register) { lastAccount=args;assert.equal(owned,false); owned=true;host.setupRequired=false;host.communityName=args.communityName; }
    return account;
  } else if(name === 'host_stop') { if(refuseStop){refuseStop=false;throw new Error('not now');}stopArrives();await stopWaitsFor;slowStart?.();slowBegin?.();host.running=false;host.ready=false;host.setupRequired=null; }
  else if(name === 'host_sharing') { assert.equal(owned,true);assert.equal(args.confirm,true);host.sharing=args.lan?'lan':args.away?'away':'local';host.awayOff=host.sharing==='away'&&!privateAccess; }
  else if(name === 'host_by_itself') host.byItself=args.on;
  else if(name === 'host_invite') { assert.equal(owned,true); if(refuseOwner)throw new Error('Owner access required to manage invitations'); if(invitationGate){invitationGate.started();await invitationGate.wait;} if(args.anywhere&&farWorks){privateAccess=true;host.awayOff=host.accessOff=false;} if(args.anywhere&&!farWorks&&host.sharing==='away')throw new Error('No way out of this house right now: no relay answered'); const wish=args.invitation,now=Math.floor(Date.now()/1000);assert.ok(wish.forever||wish.expiresInHours>0);const grant={id:`grant-${grants.length+1}`,state:'waiting',expiresAt:inviteExpiresAtOverride ?? now+wish.expiresInHours*3600,uses:wish.uses,used:0,consumed:false,revoked:false,fromAfar:!!args.anywhere,copy:'ready',madeAt:now,opened:0,joined:[]};grants.push(grant);return {id:grant.id,token:'ab'.repeat(32),expiresAt:grant.expiresAt,uses:grant.uses,...(!args.anywhere?{}:farWorks?{door:DOOR}:{doorProblem:'no relay answered'})}; }
  else if(name === 'tailcat_connect'&&deadWays-->0) { tunnels.push({name:'nothing'}); throw 'tailcat socks exited immediately (bad address or no network)'; }
  else if(name === 'tailcat_visit' || name === 'tailcat_connect') { tunnels.push({name,...args}); const visit=name==='tailcat_visit'; return {proxyPort:visit?20111:20222,tunnelKey:(visit?'11':'22').repeat(32),sameAddress:false,openToLocalPrograms:false}; }
  else if(name === 'tailcat_register_key') { assert.equal(args.invited,DOOR.address,'a key of its own for this place'); return 'nodekey:'+'ef'.repeat(32); }
  else if(name === 'tailcat_keep') { assert.equal(args.port,20222); keptPlaces.push(args.port); return null; }
  else if(name === 'tailcat_disconnect') { tunnels.push({name}); return null; }
  else if(name === 'host_backup') { assert.equal(args.confirm,true);host.backupIds=['snapshot-fixture']; }
  else if(name === 'host_restore') { assert.equal(args.id,'snapshot-fixture');assert.equal(args.confirm,true);host.sharing='local'; }
  else if(name !== 'host_open_folder' && name !== 'host_quit') throw new Error('Unexpected native command '+name);
  return {...host};
}
const entry = `import '${appPage}'; import {mount,unmount} from 'svelte'; import Host from '/src/routes/(app)/host/+page.svelte'; import Join from '/src/routes/join/+page.svelte'; import '/src/styles/styles.css'; const shown=mount(location.pathname==='/join'?Join:Host,{target:document.querySelector('#fixture')}); window.fixtureLeave=()=>{history.pushState({},'','/host');unmount(shown)}; window.fixtureReady=true;`;
const plugin = {
  name:'desktop-host-synthetic-boundaries',enforce:'pre',
  resolveId(id, importer) {
    if(id==='/__host_entry.js') return '\0host-entry';
    if(id==='$app/environment') return '\0host-env';
    if(id==='$app/navigation') return '\0host-navigation';
    if(id==='./api' && importer?.endsWith('/savedServerActions.ts')) return '\0host-metadata';
  },
  load(id) {
    if(id==='\0host-entry') return entry;
    if(id==='\0host-env') return 'export const browser=true,dev=true,building=false;';
    if(id==='\0host-navigation') return 'export async function goto(url){location.assign(url)}';
    if(id==='\0host-metadata') return 'export async function getLaunchPageConfigFrom(){return null} export async function getPublicFrontendAppMetadata(){return null}';
  },
  configureServer(server) {
    server.middlewares.use((req,res,next)=>{
      if(req.url==='/favicon.ico'){res.statusCode=204;return res.end()}
      if(!['/','/host','/join'].includes(req.url?.split('?')[0]))return next();
      res.setHeader('Content-Type','text/html; charset=utf-8');
      res.end(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Synthetic Desktop Host UI</title><style>*{box-sizing:border-box}body{margin:0;background:var(--surface-app,#1a1a2e);font:16px system-ui}#boundary{padding:8px 20px;color:white;background:#3b3148;font-size:12px}</style><div id="boundary">SYNTHETIC native/HTTP boundaries · real hosting UI and scoped stores</div>${req.url==='/'?'<h1>Community opened</h1>':'<div id="fixture"></div><script type="module" src="/__host_entry.js"></script>'}`);
    });
  }
};
const save = () => writeFile(`${scratch}/results.json`,JSON.stringify(report,null,2));
async function shot(name){const path=`${scratch}/${name}.png`;await page.screenshot({path,fullPage:true});report.screenshots.push(path)}
async function check(name, action) {
  try {await action();report.assertions.push({name,status:'PASS'});}
  catch(error) {report.assertions.push({name,status:'FAIL',error:error.stack});await shot(`failure-${report.assertions.length}`);}
  await save(); console.log(`${report.assertions.at(-1).status}: ${name}${report.assertions.at(-1).error ? `\n${report.assertions.at(-1).error}` : ''}`);
}
/** With words in it: the place where the app announces short messages is always there, and empty. */
const warnings = () => page.getByRole('alert').filter({hasText:/\S/});
const button = name => page.getByRole('button',{name,exact:true});
const title = name => page.getByRole('heading',{name,exact:true}).waitFor();
const LINK=`http://192.168.1.25:43129/join#invite=${'ab'.repeat(32)}`;
async function loadHost(hash=''){await page.goto('about:blank');await page.goto(origin+'/host'+hash);await page.waitForFunction(()=>window.fixtureReady);await page.getByRole('heading',{level:1}).waitFor();}
async function settings(){await loadHost('#settings');await title('Hosting settings');}
async function opened(){await title('Community opened');}
const pendingRoom = () => page.evaluate(()=>JSON.parse(sessionStorage.getItem('wabi.pendingChannelNavigation.v1'))?.channelId ?? null);
/** The computer was switched off and on again. */
function switchedOff(){Object.assign(host,{running:false,ready:false,setupRequired:null,sharing:'local'});}
// A restore writes a new sign-in key, so everyone is signed out: no invitation until the owner signs in again.
async function signInAfterRestore() {
  const issued=calls('host_invite');
  await page.getByLabel('Your name',{exact:true}).fill('fixture-owner');await page.getByLabel('Password',{exact:true}).fill('synthetic-password');
  await button('Sign in').click();await page.getByLabel('Password',{exact:true}).waitFor({state:'hidden'});assert.equal(calls('host_invite'),issued);
}
/** Words nobody should have to know to let a friend in, or to come. */
const plainWords = async () => assert.doesNotMatch(await page.locator('main').innerText(),/\b(key|tunnel|relay|port|proxy|Tailcat)\b/i);
const calls = name => report.commands.filter(command=>command.name===name).length;
try {
  vite=await createServer({root,configFile:false,cacheDir:`${scratch}/vite-cache`,resolve:{alias:{$lib:root+'src/lib'}},plugins:[plugin,svelte({configFile:false})],server:{host:'127.0.0.1',port:0,open:false}});
  await vite.listen();origin=`http://127.0.0.1:${vite.httpServer.address().port}`;
  browser=await chromium.launch({headless:false,executablePath:process.env.WABI_SMOKE_CHROMIUM_PATH||'/usr/bin/chromium-browser'});
  page=await browser.newPage({viewport:{width:1100,height:900}});page.setDefaultTimeout(12000); page.setDefaultNavigationTimeout(90_000);
  page.on('pageerror',e=>report.pageErrors.push(e.message));
  await page.exposeBinding('__nativeFixture',(_source,name,args)=>native(name,args));
  await page.addInitScript(()=>{window.__TAURI_INTERNALS__={invoke:(name,args)=>window.__nativeFixture(name,args)};});
  await page.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(url.origin===origin)return route.continue();
    report.requests.push({method:route.request().method(),origin:url.origin,path:url.pathname});
    if(url.origin==='https://joined.example' && url.pathname==='/api/setup/status')return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({setupRequired:joinSetup})});
    if(url.origin==='https://joined.example' && url.pathname==='/api/auth/register'){
      const body=route.request().postDataJSON();assert.equal(body.inviteToken,'ab'.repeat(32));
      return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({...account,user:{id:73,username:'fixture-member'}})});
    }
    if(url.origin==='https://joined.example'&&url.pathname==='/api/invites/look')return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({state:'waiting'})});
    if(url.origin==='https://joined.example'){
      const asked=route.request().method()+' '+url.pathname, answer={
        'GET /api/public/launch-page':{brandName:'Joined friends',logoUrl:'/uploads/face.webp'},'GET /uploads/face.webp':{},
        'GET /api/server-center/reception':{roles:[],rooms:[],waitingForRole:false},'GET /api/server-center/rules':{rules:{text:''}},'GET /api/public/frontend-app-metadata':{},
        'GET /api/channels':{channels:[{id:'talk',name:'general',channel_type:'text',position:0}]},'POST /api/server-center/reception/complete':{ok:true},
        'POST /api/channels/talk/join':{ok:true},'GET /api/channels/talk/retention':{epochs:[{label:'24h'}]}
      }[asked];
      if(answer)return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(answer)});
    }
    if(url.origin==='http://127.0.0.1:43129'){
      if(url.pathname==='/api/invites'&&route.request().method()==='GET')return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({invites:grants,joiningClosed:false,notesUnreadable:false})});
      if(/^\/api\/invites\/grant-\d+\/link$/.test(url.pathname))return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({token:'ab'.repeat(32)})});
      const id=Number(/^\/api\/user\/profile\/(\d+)$/.exec(url.pathname)?.[1]);
      const answer=id?{userId:id,isBot:bots.has(id)}:{'/api/users':accounts,'/api/public/frontend-app-metadata':{},'/api/public/launch-page':{},'/api/auth/logout':{ok:true},'/api/channels':{channels:[{id:'v',name:'general',channel_type:'voice',position:0},{id:'talk',name:'general',channel_type:'text',position:1}]}}[url.pathname];
      if(answer)return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(answer)});
    }
    // Another house: every request carries the tunnel's key, and only the last tunnel answers.
    if(['http://127.0.0.1:20111','http://127.0.0.1:20222'].includes(url.origin)){
      const visiting=url.port==='20111', key=`/_wabi-tunnel/${(visiting?'11':'22').repeat(32)}`;
      assert.ok(url.pathname.startsWith(key),'the key of this tunnel');assert.equal(tunnels.at(-1).name,visiting?'tailcat_visit':'tailcat_connect');
      const asked=route.request().method()+' '+url.pathname.slice(key.length);report.requests.at(-1).path=asked;
      if(visiting&&asked==='GET /api/setup/status'&&deafVisit-->0)return route.fulfill({status:502});
      if(!visiting&&asked==='GET /api/setup/status'&&deafOwnDoor-->0)return route.fulfill({status:502});
      if(asked==='POST /api/auth/login'){const {username,password}=route.request().postDataJSON();return username==='mia'&&password==='mia-password'?route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({...account,user:{id:74,username:'Mia'},staffPasswordReset:{at:1766000000000}})}):route.fulfill({status:401,contentType:'application/json',body:JSON.stringify({error:'Invalid username or password'})});}
      if(asked==='POST /api/auth/register')assert.equal(route.request().postDataJSON().inviteToken,'ab'.repeat(32));
      const open={'GET /api/setup/status':{setupRequired:false},'GET /api/public/launch-page':farFace,'POST /api/invites/look':{state:'waiting'},
        'POST /api/auth/register':{...account,user:{id:74,username:'Mia'}},'POST /api/addons/tailcat/keys':{id:'k'},'GET /api/addons/tailcat/connect':{address:addressTries++<1?null:'tcMembers',pipePort:3002}};
      const inside={'GET /api/addons/tailcat/connect':{address:'tcMembers',pipePort:3002,invitedAddress:knowsInvitation?DOOR.address:'tcSomebodyElse'},'GET /api/setup/status':{setupRequired:false},'GET /api/public/launch-page':{brandName:'Far friends'},'GET /api/server-center/reception':{roles:[],rooms:[],waitingForRole:false},'GET /api/server-center/rules':{rules:{text:''}},
        'GET /api/public/frontend-app-metadata':{},'GET /api/channels':{channels:[{id:'far-talk',name:'general',channel_type:'text',position:0}]},'POST /api/server-center/reception/complete':{ok:true},'POST /api/auth/logout':{ok:true}};
      const answer=(visiting?open:inside)[asked];
      if(answer)return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(answer)});
      return route.fulfill({status:403,contentType:'application/json',body:JSON.stringify({error:'not through this door: '+asked})});
    }
    throw new Error('Unexpected external request '+url.origin+url.pathname);
  });
  await check('The first screen has two ways, and an address never starts hosting',async()=>{
    await loadHost();await title('What do you want to do?');
    assert.equal(await page.locator('.choice').count(),2);
    const headingColor=await page.locator('h1').evaluate(element=>getComputedStyle(element).color);
    assert.notEqual(headingColor,'rgb(0, 0, 0)','standalone hosting must initialize the existing theme');
    await shot('01-start');
    await page.locator('.choice',{hasText:'I have an invitation'}).click();await title('Paste your invitation');
    await page.getByLabel('Your friend\'s message, a link or a server address').fill('https://joined.example');
    joinSetup=true;await button('Go on').click();
    await page.getByRole('alert').filter({hasText:'hasn\'t finished setting it up'}).waitFor();
    assert.equal(calls('host_start'),0);assert.equal(await page.evaluate(()=>localStorage.getItem('wabi.nextWindow.serverUrl')),null);
    await page.getByLabel('Your friend\'s message, a link or a server address').fill('hello');await button('Go on').click();
    await page.getByRole('alert').filter({hasText:'isn\'t an invitation from Wabi'}).waitFor();assert.doesNotMatch(await page.locator('main').innerText(),/Error|undefined|TypeError/);
    await shot('02-join');await button('Back').click();await title('What do you want to do?');
  });
  await check('One form: what is missing stands at its field, and a failed start keeps what was typed',async()=>{
    await page.locator('.choice',{hasText:'Make a place'}).click();await title('Make a place for your friends');
    await button('Make it').click();await page.locator('#owner-name-foot[role], #owner-name-foot [role=alert]').waitFor();
    assert.equal(await page.evaluate(()=>document.activeElement.id),'owner-name');assert.equal(calls('host_start'),0);
    await page.getByLabel('Your name',{exact:true}).fill('Alex');await page.getByLabel('Password',{exact:true}).fill('short');
    assert.equal(await page.getByLabel('What should it be called?').getAttribute('placeholder'),"Alex's place");
    await button('Make it').click();await page.locator('#owner-password-foot [role=alert]').waitFor();
    await page.getByLabel('What should it be called?').fill('Synthetic friends');await page.getByLabel('Password',{exact:true}).fill('synthetic-password');
    failStart=true;await button('Make it').click();
    await page.getByRole('alert').filter({hasText:'did not work'}).waitFor();
    assert.doesNotMatch(await page.locator('main').innerText(),/Port is already in use/);
    await button('What the computer says').click();await page.getByText('Port is already in use',{exact:false}).waitFor();
    assert.equal(await page.getByLabel('What should it be called?').inputValue(),'Synthetic friends');assert.equal(await page.getByLabel('Password',{exact:true}).inputValue(),'synthetic-password');assert.equal(calls('host_account'),0);
    assert.equal(await page.locator('main').evaluate(element=>getComputedStyle(element).overflowY),'auto','long onboarding must scroll within the app shell');
    await shot('03-startup-failed');failStart=false;
  });
  await check('The owner is made only after the start, with the permanent @name they read; nothing is shared yet',async()=>{
    await button('Make it').click();await title('Synthetic friends is ready');
    assert.equal(calls('host_account'),1);assert.deepEqual([lastAccount.username,lastAccount.handle,lastAccount.communityName],['Alex','alex','Synthetic friends']);
    const saved=await page.evaluate(()=>JSON.parse(localStorage.getItem('wabi.savedServers.v1')));
    assert.equal(saved.entries[0].url,host.localUrl);assert.equal(saved.entries[0].localAlias,'Synthetic friends');assert.equal(saved.entries[0].lastDbUserId,42);
    assert.equal(await page.evaluate(()=>localStorage.getItem('wabi.nextWindow.serverUrl')),host.localUrl);
    assert.equal(host.sharing,'local');assert.equal(calls('host_invite'),0);await shot('04-ready');
  });
  await check('Inviting asks before it opens to the Wi-Fi, then shows a code and a link without anybody typing an address',async()=>{
    await button('Invite a friend').click();await title('Let your friends in?');await plainWords();await shot('05-wifi');
    await button('Back').click();await title('My communities');
    assert.equal(calls('host_sharing'),0);assert.equal(calls('host_invite'),0);
    await button('Invite a friend').click();await button('Let friends in').click();await title('Send this to your friend');
    await page.locator('#invite-result').waitFor();assert.equal(host.sharing,'lan');
    assert.equal(await page.locator('#invite-result').inputValue(),LINK);
    const picture=page.getByRole('img',{name:'One-use invitation QR code'});await picture.waitFor();
    // The message works from another house, and nobody has to add a word to it.
    const letter=await page.locator('#invite-message').inputValue();assert.ok(letter.endsWith(FAR));assert.match(letter,/Synthetic friends[^]*releases\/tag\/dev[^]*“I have an invitation”/);assert.doesNotMatch(letter.replace(FAR,''),/\b(key|tunnel|relay|port)\b/i);
    firstQr=await picture.getAttribute('src');assert.match(firstQr,/^data:image\/png;base64,/);await plainWords();await shot('06-code');
  });
  await check('Without a way out of this house it says so, and the code for the Wi-Fi still works',async()=>{
    await givenAway();farWorks=false;await loadHost('#invite');await title('Show this to your friend');await page.getByText("From another house it doesn't work right now.",{exact:false}).waitFor();
    assert.equal(await page.locator('#invite-message').count(),0);assert.equal(await page.locator('#invite-result').inputValue(),LINK);await shot('06-code-wifi-only');
    farWorks=true;await button('Try again').click();await title('Send this to your friend');await page.locator('#invite-message').waitFor();
  });
  await check('Whoever said yes only to the Wi-Fi is asked again before other houses get in',async()=>{
    const issued=calls('host_invite');await page.evaluate(()=>localStorage.removeItem('wabi.host.anywhere.v1'));
    await loadHost('#invite');await title('Let your friends in?');assert.equal(calls('host_invite'),issued);await button('Let friends in').click();await page.locator('#invite-message').waitFor();
  });
  await check('Another address redraws the same invitation; without a network none is used up',async()=>{
    lanAddresses.push('http://10.0.0.2:43129');const issued=calls('host_invite');
    await button("It doesn't open?").click();await button('Make a new link').click();await page.waitForFunction(()=>!document.querySelector('main button:disabled')&&document.querySelector('#invite-result'));
    assert.equal(calls('host_invite'),issued+1);
    if(!await page.locator('#lan-address').count())await button("It doesn't open?").click();
    await page.locator('#lan-address').selectOption(lanAddresses[1]);
    assert.equal(await page.locator('#invite-result').inputValue(),LINK.replace('192.168.1.25','10.0.0.2'));assert.equal(calls('host_invite'),issued+1);
    await page.waitForFunction(old=>{const src=document.querySelector('.invitation-qr img')?.src;return src&&src!==old},firstQr);await shot('07-code-help');
    lanAddresses=[];await button('Make a new link').click();await page.getByRole('alert').filter({hasText:'find your home network'}).waitFor();
    assert.equal(calls('host_invite'),issued+1);assert.equal(await page.locator('#invite-result').count(),0);
    lanAddresses=['http://192.168.1.25:43129'];await button('Try again').click();await page.locator('#invite-result').waitFor();
  });
  await check('It notices a friend, not an AI, and leads into the room with the cursor asked for',async()=>{
    bots.add(50);accounts=[...accounts,{userId:50,username:'claude'}];await page.waitForTimeout(3500);await title('Send this to your friend');
    accounts=[...accounts,{userId:51,username:'Mia'}];await title('Mia is here');await shot('08-here');
    await button('Say hi').click();await opened();
    assert.equal(await pendingRoom(),'talk');assert.ok(await page.evaluate(()=>sessionStorage.getItem('wabi.cursorInRoom.v1')));
  });
  await check('After a restart it says that friends are shut out; one press lets them in, and nothing does it by itself',async()=>{
    switchedOff();const sharing=calls('host_sharing');
    await loadHost();await title("Your friends can't get in yet");await page.waitForTimeout(3000);assert.equal(calls('host_sharing'),sharing);assert.equal(host.running,false);await shot('09-closed');
    await button('Let them in again').click();await opened();assert.equal(host.sharing,'lan');
    switchedOff();await loadHost();await button('I know, get on with it').click();await opened();assert.equal(host.running,true);assert.equal(host.sharing,'local');
  });
  await check('A page the window kept is asked anew when somebody comes back to it',async()=>{
    switchedOff();await loadHost();await title("Your friends can't get in yet");
    Object.assign(host,{running:true,ready:true,setupRequired:false,sharing:'lan'});
    await page.evaluate(()=>{window.kept=true;dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));});
    await page.waitForFunction(()=>!window.kept);await title('My communities');await page.getByText('Open to your friends',{exact:true}).waitFor();
  });
  await check('In a café: only friends in other houses, and the Wi-Fi stays shut in every way',async()=>{
    host.sharing='local';const keptAddresses=lanAddresses;lanAddresses=[];
    await loadHost('#invite');await title('Let your friends in?');await button('Only friends in other houses').click();await title('Send this to your friend');
    await page.locator('#invite-message').waitFor();assert.equal(host.sharing,'away');
    assert.equal(await page.locator('#invite-result').count(),0);assert.equal(await page.locator('.invitation-qr').count(),0);await page.getByText('Your Wi-Fi is shut right now.',{exact:false}).waitFor();await plainWords();await shot('06-code-away');
    const issued=calls('host_invite');await loadHost('#invite');await page.locator('#invite-message').waitFor();assert.equal(calls('host_invite'),issued,'it is not asked again, and the one nobody has yet is shown again');
    farWorks=false;await button("It doesn't open?").click();await button('Make a new link').click();await page.getByRole('alert').filter({hasText:'nobody gets in right now'}).waitFor();assert.equal(await page.locator('#invite-message').count(),0);
    farWorks=true;await button('Try again').click();await page.locator('#invite-message').waitFor();
    lanAddresses=keptAddresses;await button('Open it to the Wi-Fi').click();await title('Let your friends in?');await button('Let friends in').click();await page.locator('#invite-result').waitFor();assert.equal(host.sharing,'lan');
  });
  await check('After a restart the tick is for the next time; pressing nothing opens nothing',async()=>{
    switchedOff();await loadHost();await title("Your friends can't get in yet");const sharing=calls('host_sharing');
    const tick=page.getByRole('checkbox',{name:/Open by itself when Wabi starts/});assert.equal(await tick.isChecked(),false);await tick.check();await page.waitForFunction(()=>!document.querySelector('main button:disabled'));
    assert.equal(host.byItself,true);assert.equal(await tick.isChecked(),true);assert.equal(host.running,false);assert.equal(calls('host_sharing'),sharing);await plainWords();await shot('09-closed-tick');
    await button('Only friends in other houses').click();await opened();assert.equal(host.sharing,'away');
    await loadHost();await page.getByText('Open to friends in other houses',{exact:true}).waitFor();
    await button('Hosting settings').click();await title('Hosting settings');await tick.uncheck();await page.waitForFunction(()=>!document.querySelector('main button:disabled'));assert.equal(host.byItself,false);
    await button('Only me').click();await button('Continue').click();await button('Only me').waitFor({state:'detached'});assert.equal(host.sharing,'local');
  });
  await check('Without a network nothing opens, and "stay out" shuts what was open',async()=>{
    lanAddresses=[];switchedOff();const sharing=calls('host_sharing');
    await loadHost();await button('Let them in again').click();await page.getByRole('alert').filter({hasText:'find your home network'}).waitFor();
    assert.equal(calls('host_sharing'),sharing,'no address, so it was never opened');assert.equal(host.sharing,'local');
    host.sharing='lan'; // as after a try that broke off halfway
    await page.waitForTimeout(3000);await button('I know, get on with it').click();await opened();assert.equal(host.sharing,'local');
    lanAddresses=['http://192.168.1.25:43129'];await loadHost('#invite');await title('Let your friends in?');
    lanAddresses=[];await button('Let friends in').click();await page.getByRole('alert').filter({hasText:'find your home network'}).waitFor();assert.equal(host.sharing,'local');
    lanAddresses=['http://192.168.1.25:43129'];await button('Let friends in').click();await page.locator('#invite-result').waitFor();
  });
  await check('A changed address is shown to pass on, once',async()=>{
    switchedOff();lanAddresses=['http://192.168.1.77:43129','http://192.168.7.7:43129'];const issued=calls('host_invite');
    await loadHost();await button('Let them in again').click();await title('Friends in your Wi-Fi need a new link');
    assert.equal(await page.locator('#invite-result').inputValue(),lanAddresses[0]);assert.equal(calls('host_invite'),issued);await shot('10-moved');
    await page.locator('#lan-address').selectOption(lanAddresses[1]);assert.equal(await page.locator('#invite-result').inputValue(),lanAddresses[1]);
    await button('Go in').click();await opened();
    switchedOff();await loadHost();await button('Let them in again').click();await opened();lanAddresses=['http://192.168.1.25:43129'];
  });
  await check('An invitation that is too old goes away and offers a new one',async()=>{
    await givenAway();inviteExpiresAtOverride=Math.floor(Date.now()/1000)+4;
    try {
      await loadHost('#invite');await page.locator('#invite-result').waitFor();
      await page.getByText('That invitation is too old now.',{exact:false}).waitFor();assert.equal(await page.locator('#invite-result').count(),0);assert.equal(await page.locator('.invitation-qr').count(),0);
    } finally { inviteExpiresAtOverride=undefined; }
    await button('Make a new link').click();await page.locator('#invite-result').waitFor();
  });
  await check('When the server dies, the code does not stay',async()=>{
    switchedOff();host.error='The community stopped unexpectedly.';await title("Your friends can't get in yet");
    await page.getByRole('alert').filter({hasText:'It stopped by itself'}).waitFor();
    assert.equal(await page.getByText('every time Wabi shuts down').count(),0,'one reason, not two');
    Object.assign(host,{running:true,ready:true,setupRequired:false,error:null});
  });
  await check('The overview names the place and its state; Stop asks first',async()=>{
    await loadHost();await title('My communities');await page.getByText('Only you can get in',{exact:true}).waitFor();await shot('11-overview');
    const left=(selector)=>page.locator(selector).first().evaluate(element=>Math.round(element.getBoundingClientRect().left));
    assert.equal(await left('.community-list'),await left('h1'),'the place stands under its heading');
    await button('Hosting settings').click();await title('Hosting settings');await shot('12-settings');
    await button('Stop').click();await button('Cancel').click();assert.equal(calls('host_stop'),0);
    await button('Stop').click();await button('Continue').click();await page.getByText('Closed',{exact:true}).waitFor();assert.equal(calls('host_stop'),1);
    host.sharing='lan';await page.waitForTimeout(3000);await page.getByText('Closed',{exact:true}).waitFor(); // the app remembers the last choice of a server that is off
    await button('Open').click();await title("Your friends can't get in yet");await button('I know, get on with it').click();await opened();assert.equal(calls('host_account'),1);
  });
  await check('A doubt about the data is said on both pages, with the reason folded below',async()=>{
    const doubt=page.getByRole('alert').filter({hasText:'Something does not look right with the data'}),reason='change 41 (message_created) is in no table';
    await loadHost();await title('My communities');assert.equal(await doubt.count(),0);
    host.olderFiles=`The files of the older version stay until you delete them: ${reason}`;
    await loadHost();await title('My communities');await doubt.waitFor();
    for(const shown of ['the overview','the settings']){
      assert.equal(await page.getByText(reason).count(),0,`${shown}: the reason is folded`);
      await button('What the computer says').click();await doubt.getByText(reason).waitFor();
      if(shown==='the overview'){await shot('11-older-files');await button('Hosting settings').click();await title('Hosting settings');await doubt.waitFor();}
    }
    delete host.olderFiles;
  });
  await check('A start that takes long can be stopped, and that is no failure',async()=>{
    switchedOff();await loadHost();await title("Your friends can't get in yet");
    const stops=calls('host_stop');slowStart=()=>{};
    await button('I know, get on with it').click();await page.getByRole('status').filter({hasText:'can take several minutes'}).waitFor();
    await button('Stop').click();await page.waitForFunction(()=>!document.querySelector('main button:disabled'));
    assert.equal(calls('host_stop'),stops+1);assert.equal(await warnings().count(),0);assert.equal(await page.getByText('can take several minutes').count(),0);
    await title("Your friends can't get in yet");await button('I know, get on with it').click();await opened();
  });
  await check('The place opens by itself at the start, that takes long, and there is a way out of it',async()=>{
    switchedOff();slowBegin=()=>{};const stops=calls('host_stop');await page.goto('about:blank');await page.goto(origin+'/host');
    const slow=page.getByRole('status').filter({hasText:'can take several minutes'});await slow.waitFor();await shot('22-begins-slowly');
    await slow.getByRole('button',{name:'Stop',exact:true}).click();await title("Your friends can't get in yet");assert.equal(calls('host_stop'),stops+1);assert.equal(await warnings().count(),0);
    Object.assign(host,{running:true,ready:true,setupRequired:false});
  });
  await check('The Wi-Fi and a backup start the server again too, and that can be stopped as well',async()=>{
    const stopIt=async()=>{
      const stops=calls('host_stop'),slow=page.getByRole('status').filter({hasText:'can take several minutes'});
      await slow.getByRole('button',{name:'Stop',exact:true}).click();await slow.waitFor({state:'detached'});
      assert.equal(calls('host_stop'),stops+1);assert.equal(await warnings().count(),0);
      Object.assign(host,{running:true,ready:true,setupRequired:false,error:null});
    };
    await settings();await button('Open it to the Wi-Fi').click();await title('Let your friends in?');
    slowStart=()=>{};await button('Let friends in').click();await stopIt();assert.equal(host.sharing,'local');
    await settings();await button('Backup').first().click();slowStart=()=>{};await button('Continue').click();
    let stops=calls('host_stop');const line=page.locator('.community-busy');let copied;stopWaitsFor=new Promise(done=>{copied=done;});const stopArrived=new Promise(done=>{stopArrives=done;});
    const stop=line.getByRole('button',{name:'Stop',exact:true}),says=line.filter({hasText:'still copying, it finishes that first'});
    refuseStop=true;await stop.click();await page.waitForTimeout(300);assert.equal(await says.count(),0,'nothing stops, so nobody promises it');
    await stop.click();await says.waitFor();stops+=1;
    await stopArrived;assert.equal(calls('host_stop'),stops+1);assert.equal(await line.getByRole('button').count(),0);
    copied();stopWaitsFor=null;await line.waitFor({state:'detached'});
    await page.getByRole('status').filter({hasText:'Snapshot saved'}).waitFor();assert.equal(await warnings().count(),0);
    assert.equal(host.running,false);await page.getByText('Closed',{exact:true}).waitFor();
    Object.assign(host,{running:true,ready:true,setupRequired:false,error:null,backupIds:[]});
  });
  await check('When the stop after a backup needed force, the page says both',async()=>{
    await settings();await button('Backup').first().click();slowStart=()=>{};forcedStop='The server needed a forced stop. Restart and check recovery.';await button('Continue').click();
    await page.locator('.community-busy').getByRole('button',{name:'Stop',exact:true}).click();
    await page.getByRole('status').filter({hasText:'Snapshot saved'}).waitFor();
    await page.getByRole('alert').getByRole('button',{name:'What the computer says'}).click();await page.getByText('needed a forced stop').waitFor();
    forcedStop=null;Object.assign(host,{running:true,ready:true,setupRequired:false,error:null,backupIds:[]});
  });
  await check('Restart uses one native operation and keeps community identity',async()=>{
    await settings();const identity=host.serverId;await button('Restart').click();await button('Continue').click();await page.locator('.community-busy').waitFor({state:'hidden'});await page.waitForFunction(()=>!document.querySelector('main button:disabled'));assert.equal(calls('host_restart'),1);assert.equal(host.serverId,identity);
  });
  await check('An address for the Wi-Fi is refused before anything is issued while it is shut; opening it asks first',async()=>{
    const issued=calls('host_invite'), sharing=calls('host_sharing');
    await page.locator('#share-address').fill('http://192.168.1.25:43129');await button('Create one-use invitation').click();await page.getByRole('alert').filter({hasText:'needs the Wi-Fi to be open'}).waitFor();assert.equal(calls('host_invite'),issued);
    await button('Open it to the Wi-Fi').click();await title('Let your friends in?');assert.equal(calls('host_sharing'),sharing);
    await button('Let friends in').click();await title('Hosting settings');await button('Close it to the Wi-Fi').waitFor();assert.equal(calls('host_sharing'),sharing+1);
    await page.locator('#share-address').fill('http://127.0.0.1:43129');await button('Create one-use invitation').click();await page.getByRole('alert').filter({hasText:'only works on this computer'}).waitFor();assert.equal(calls('host_invite'),issued);
    await page.locator('#share-address').fill('http://192.168.1.25:43129');await button('Create one-use invitation').click();await page.locator('#invite-result').waitFor();assert.equal(await page.locator('#invite-result').inputValue(),LINK);
  });
  await check('Whoever is refused as the owner gets the form for it, in the settings too',async()=>{
    const issued=calls('host_invite');assert.equal(await page.getByRole('button',{name:'Sign in as owner to manage invitations'}).count(),0);
    refuseOwner=true;await button('Create one-use invitation').click();await page.getByRole('alert').filter({hasText:"not the owner's account"}).waitFor();await page.locator('#signin-password').waitFor();
    refuseOwner=false;wrongPassword=true;await page.getByLabel('Your name',{exact:true}).fill('fixture-owner');await page.getByLabel('Password',{exact:true}).fill('not-this-one');await button('Sign in').click();
    await page.getByRole('alert').filter({hasText:'Name or password is wrong'}).waitFor();assert.ok(await page.locator('#signin-password').isVisible(),'after a wrong password the form stays');
    wrongPassword=false;await page.getByLabel('Password',{exact:true}).fill('synthetic-password');await button('Sign in').click();
    await page.locator('#signin-password').waitFor({state:'detached'});await button('Create one-use invitation').click();await page.locator('#invite-result').waitFor();assert.equal(calls('host_invite'),issued+2);
  });
  await check('Backup and restore route through confirmed native commands',async()=>{
    const backups=calls('host_backup');
    await page.getByRole('button',{name:'Backup',exact:true}).first().click();await page.getByRole('button',{name:'Continue',exact:true}).click();await page.getByLabel('Saved snapshots').selectOption('snapshot-fixture');assert.equal(calls('host_backup'),backups+1);
    await button('Restore snapshot').click();await button('Continue').click();await page.getByRole('status').filter({hasText:'Snapshot restored'}).waitFor();assert.equal(calls('host_restore'),1);assert.equal(await page.locator('#invite-result').count(),0);
    await signInAfterRestore();
  });
  await check('Invitation retains its validated destination during an asynchronous native request',async()=>{
    let begin, release;const started=new Promise(resolve=>begin=resolve);const wait=new Promise(resolve=>release=resolve);
    invitationGate={started:begin,wait};
    try {
      const guest=page.locator('#share-address');await guest.fill('https://intended.example');await button('Create one-use invitation').click();await started;
      assert.equal(await guest.isDisabled(),true);
      await guest.evaluate(input=>{input.value='https://different.example';input.dispatchEvent(new Event('input',{bubbles:true}));});
      release();await page.locator('#invite-result').waitFor();
      assert.equal(new URL(await page.locator('#invite-result').inputValue()).origin,'https://intended.example');
    } finally {release();invitationGate=undefined;}
  });
  const forgetTokens=()=>page.evaluate(()=>{for(const store of [localStorage,sessionStorage])for(const key of Object.keys(store))if(/token|auth/i.test(key))store.removeItem(key)});
  await check('A sign-in that only the system keeps is found, and nobody is asked again',async()=>{
    assert.ok(keychain.has(host.localUrl));await forgetTokens();await loadHost('#invite');await title('Let your friends in?');
  });
  await check('Whoever is not signed in is asked for the owner first, then gets the code',async()=>{
    await forgetTokens();keychain.clear();
    await loadHost('#invite');await title('Is it you?');await page.getByLabel('Your name',{exact:true}).fill('Alex');await page.getByLabel('Password',{exact:true}).fill('synthetic-password');await button('Sign in').click();
    await title('Let your friends in?');await button('Let friends in').click();await page.locator('#invite-result').waitFor();
  });
  await check('Invite join clears fragment, creates only remote member, preserves local account scope',async()=>{
    joinSetup=true;const starts=calls('host_start'),accounts=calls('host_account');await page.goto(origin+`/join#ticket=${encodeURIComponent(`https://joined.example/join#invite=${'ab'.repeat(32)}`)}`);await page.getByLabel('Your name',{exact:true}).waitFor();assert.equal(new URL(page.url()).hash,'');
    await page.getByRole('heading',{name:'Joined friends',exact:true}).waitFor();await page.getByText('joined.example',{exact:true}).waitFor();
    await page.getByRole('button',{name:'Sign in',exact:true}).click();await page.getByRole('alert').filter({hasText:"hasn't finished setting it up"}).waitFor();assert.equal(new URL(page.url()).pathname,'/join');assert.equal(await page.evaluate(()=>localStorage.getItem('wabi.nextWindow.serverUrl')),host.localUrl);joinSetup=false;
    await page.getByLabel('Your name',{exact:true}).fill('Fixture member');await page.getByText("You'll be @fixturemember here.",{exact:false}).waitFor();await page.getByLabel('Password',{exact:true}).fill('member-password');await page.getByRole('button',{name:'Join',exact:true}).click();await page.getByRole('heading',{name:'Community opened'}).waitFor();
    assert.equal(await page.evaluate(()=>JSON.parse(sessionStorage.getItem('wabi.pendingChannelNavigation.v1')).channelId),'talk','an empty Welcome page is left out');
    assert.equal(calls('host_start'),starts);assert.equal(calls('host_account'),accounts);
    const saved=await page.evaluate(()=>JSON.parse(localStorage.getItem('wabi.savedServers.v1')));
    assert.equal(saved.entries.length,2);assert.equal(saved.entries.find(x=>x.url===host.localUrl).lastDbUserId,42);assert.equal(saved.entries.find(x=>x.url==='https://joined.example').lastDbUserId,73);
  });
  const paste=async(text,title='Far friends')=>{await loadHost();await page.locator('.choice',{hasText:'I have an invitation'}).click();await page.locator('#join-address').fill(text);await button('Go on').click();await page.getByRole('heading',{name:title,exact:true}).waitFor();};
  await check('From another house: paste the message, a name, a password, and in; the invitation\'s key is gone afterwards',async()=>{
    addressTries=0;deafOwnDoor=2;deafVisit=2;const started=Date.now();
    await paste(`Come to "Far friends" on Wabi! 1. Get Wabi: https://github.com/AzureFoxStudios/wabi/releases/tag/dev 2. Open it${FAR}`);
    assert.equal(await warnings().count(),0,'a first silence is no answer');
    assert.equal(new URL(page.url()).hash,'');assert.deepEqual(tunnels.at(-1),{name:'tailcat_visit',address:DOOR.address,pipePort:3003,key:DOOR.key});
    await page.getByText('This place is new on this computer.',{exact:true}).waitFor();assert.doesNotMatch(await page.locator('main').innerText(),/127\.0\.0\.1|this Wi-Fi|tunnel|relay/i);await plainWords();await page.getByText('Already have an account here? Sign in').waitFor();await shot('15-far-join');
    await page.getByLabel('Your name',{exact:true}).fill('Mia');await page.getByLabel('Password',{exact:true}).fill('mia-password');await button('Join').click();await opened();
    assert.deepEqual(tunnels.at(-1),{name:'tailcat_connect',address:'tcMembers',pipePort:3002,invited:DOOR.address});assert.deepEqual(keptPlaces,[20222]);
    assert.equal(await page.evaluate(()=>localStorage.getItem('wabi.nextWindow.serverUrl')),'http://127.0.0.1:20222');assert.equal(await pendingRoom(),'far-talk');
    const kept=await page.evaluate(()=>{const all={...localStorage,...sessionStorage};delete all['wabi.host.invitations.v1'];return JSON.stringify(all);});/* That one is the owner's: this browser plays both, and an owner's app keeps the key to write the message again. */assert.ok(!kept.includes(DOOR.key)&&!kept.includes('22'.repeat(32)),'no key is kept');
    const saved=JSON.parse(JSON.parse(kept)['wabi.savedServers.v1']).entries.find(({url})=>url==='http://127.0.0.1:20222');assert.equal(saved.localAlias,'Far friends');assert.equal(saved.lastDbUserId,74);
    console.log(`far join: ${Date.now()-started} ms`);
  });
  await check('From another house with an account already: sign in on the same page',async()=>{
    await paste(FAR);await button('Sign in').click();await page.getByLabel('Your name',{exact:true}).fill('@mia');await page.getByLabel('Password',{exact:true}).fill('wrong');await shot('16-far-sign-in');
    await button('Sign in').click();await page.getByRole('alert').filter({hasText:'Name or password is wrong'}).waitFor();
    await page.getByLabel('Password',{exact:true}).fill('mia-password');await button('Sign in').click();await opened();
    assert.equal(tunnels.at(-1).name,'tailcat_connect');
    assert.deepEqual(await page.evaluate(()=>JSON.parse(sessionStorage.getItem('wabi.staffReset.signedIn'))),{server:'http://127.0.0.1:20222',user:74,at:1766000000000},'the app that opens says that staff set the password');await page.evaluate(()=>sessionStorage.clear());
  });
  await check('From another house: the change-over fails, the account stands, and the next press gets in',async()=>{
    await page.evaluate(()=>{localStorage.removeItem('wabi.join.name')});deadWays=1;await paste(FAR);
    await page.getByLabel('Your name',{exact:true}).fill('Mia');await page.getByLabel('Password',{exact:true}).fill('mia-password');await button('Join').click();
    await page.getByRole('alert').filter({hasText:'Your account is made. Only the last step is missing'}).waitFor();await plainWords();
    // Another name would be another account, and the invitation is used up: both stand as they are.
    for(const label of ['Your name','Password'])assert.equal(await page.getByLabel(label,{exact:true}).isDisabled(),true,label);
    assert.equal(await page.getByText('Already have an account here?').count(),0);await shot('17-far-almost');
    const registered=report.requests.filter(({path})=>path==='POST /api/auth/register').length;await button('Join').click();await opened();
    assert.equal(report.requests.filter(({path})=>path==='POST /api/auth/register').length,registered,'one account');assert.equal(tunnels.at(-1).name,'tailcat_connect');
  });
  await check('From another house: a place without a name is new too, and one that says a known name late gets nothing yet',async()=>{
    await page.evaluate(()=>localStorage.removeItem('wabi.join.name'));const list=await page.evaluate(()=>localStorage.getItem('wabi.savedServers.v1'));
    farFace={};await paste(FAR,"You're invited");await page.getByText('This place is new on this computer.',{exact:true}).waitFor();await plainWords();await shot('20-far-no-name');
    const sent=()=>report.requests.filter(({path})=>/^POST \/api\/auth\//.test(path)).length,before=sent();
    farFace={brandName:'F\u0430r friends'};await page.getByLabel('Your name',{exact:true}).fill('Mia');await page.getByLabel('Password',{exact:true}).fill('mia-password');await button('Join').click();
    await page.getByText('is in your list already',{exact:false}).waitFor();await button('Join').waitFor();assert.equal(sent(),before,'neither the name nor the password went out');await shot('21-far-late-name');
    await button('Join').click();await opened();assert.equal(sent(),before+1,'who has seen it can go on');
    farFace={brandName:'Far friends'};await page.evaluate((list)=>localStorage.setItem('wabi.savedServers.v1',list),list);
  });
  await check('From another house: another place answers, so nothing is kept and the page says so',async()=>{
    await page.evaluate(()=>localStorage.removeItem('wabi.join.name'));await paste(FAR);await page.getByText('“Far friends” is in your list already',{exact:false}).waitFor();await plainWords();await shot('19-far-same-name');
    const before=keptPlaces.length,list=()=>page.evaluate(()=>JSON.stringify(Object.entries(localStorage).filter(([key])=>/savedServers|token|auth|serverUrl/i.test(key)).sort())),was=await list();
    knowsInvitation=false;await page.getByLabel('Your name',{exact:true}).fill('Mia');await page.getByLabel('Password',{exact:true}).fill('mia-password');await button('Join').click();
    await page.getByRole('alert').filter({hasText:'a different place answered'}).waitFor();await plainWords();assert.equal(keptPlaces.length,before);assert.equal(tunnels.at(-1).name,'tailcat_disconnect');
    assert.equal(await list(),was,'the list, the sign-ins and the place that opens next are as before');
    knowsInvitation=true;await button('Join').click();await opened();assert.equal(keptPlaces.length,before+1);
  });
  await check('From another house: who leaves the page in the middle of joining stays where they went',async()=>{
    await page.evaluate(()=>localStorage.removeItem('wabi.join.name'));await paste(FAR);const server=await page.evaluate(()=>localStorage.getItem('wabi.nextWindow.serverUrl'));
    await page.getByLabel('Your name',{exact:true}).fill('Mia');await page.getByLabel('Password',{exact:true}).fill('mia-password');const before=tunnels.length;deadWays=0;addressTries=-3;
    await button('Join').click();await page.waitForRequest(request=>request.url().endsWith('/api/addons/tailcat/connect'));await page.evaluate(()=>window.fixtureLeave());
    await title('My communities');await page.waitForTimeout(6000);assert.equal(new URL(page.url()).pathname,'/host');await title('My communities');
    assert.equal(await page.locator('.community-list li',{hasText:'Far friends'}).locator('p').innerText(),'@Mia','an address on this computer says nothing');
    assert.equal(tunnels.length,before,'nothing is connected behind the next page');assert.equal(await page.evaluate(()=>localStorage.getItem('wabi.nextWindow.serverUrl')),server);addressTries=0;
  });
  await check('Open for other houses only, with private access switched off in Admin: the page says that nobody gets in',async()=>{
    const before={...host},was=privateAccess;Object.assign(host,{running:true,ready:true,setupRequired:false,sharing:'away',awayOff:true});
    await loadHost();await page.getByText('Nobody gets in: private access is off',{exact:true}).waitFor();assert.equal(await page.getByText('Open to friends in other houses',{exact:true}).count(),0);await shot('18-away-off');
    await settings();await page.getByText("private access is switched off. “Invite a friend” switches it on again.",{exact:false}).waitFor();
    host.awayOff=false;await loadHost();await page.getByText('Open to friends in other houses',{exact:true}).waitFor();Object.assign(host,before);privateAccess=was;
  });
  await check('Private access is switched off in Admin: “Invite a friend” says beforehand that it switches it on',async()=>{
    const before={...host},was=privateAccess,line=()=>page.getByText('Private access is switched off. “Invite a friend” switches it on again.',{exact:true});
    for(const [sharing,running] of [['lan',true],['local',true],['away',true],['local',false]]){Object.assign(host,{running,ready:running,setupRequired:running?false:null,sharing,awayOff:sharing==='away',accessOff:true});await loadHost();await line().waitFor();if(sharing==='lan'){await shot('20-invite-switches-on');await settings();await line().waitFor();}}
    Object.assign(host,{running:true,ready:true,setupRequired:false,sharing:'lan',awayOff:false,accessOff:false});await loadHost();await page.getByRole('button',{name:'Invite a friend',exact:true}).first().waitFor();assert.equal(await line().count(),0);
    Object.assign(host,before);privateAccess=was;
  });
  await check('Narrow layout has no horizontal overflow and keeps primary actions reachable',async()=>{
    await page.setViewportSize({width:390,height:844});
    for(const [hash,name] of [['','My communities'],['#invite','Send this to your friend'],['#settings','Hosting settings']]){
      await loadHost(hash);await title(name);if(hash==='#invite')await page.locator('#invite-result').waitFor();
      assert.equal(await page.locator('main').evaluate(main=>main.scrollWidth<=main.clientWidth&&document.documentElement.scrollWidth<=innerWidth),true,name);
    }
    await shot('13-narrow-settings');await page.setViewportSize({width:1100,height:900});
  });
  await check('"I know, get on with it" takes a name and a password and goes straight into the room',async()=>{
    host=fresh();owned=false;accounts=[{userId:42,username:'fixture-owner'}];await page.evaluate(()=>{localStorage.clear();sessionStorage.clear()});
    await loadHost();await button('I know, get on with it').click();await title('Make a place for your friends');assert.equal(await page.locator('#community-name').count(),0);
    await page.getByLabel('Password',{exact:true}).fill('synthetic-password');await page.getByLabel('Your name',{exact:true}).fill('มีอา');
    // A name that gives no @name: the one Wabi makes up is shown before anything is made, also when Enter is pressed at the name.
    await page.getByLabel('Your name',{exact:true}).press('Enter');await page.getByLabel('Permanent handle',{exact:true}).waitFor();await page.waitForTimeout(300);assert.equal(owned,false);
    await page.getByLabel('Permanent handle',{exact:true}).fill('mia');await page.getByText("It will be called “มีอา's place”.",{exact:false}).waitFor();await shot('14-quick');
    await button('Make it').click();await opened();
    assert.deepEqual([lastAccount.handle,lastAccount.communityName],['mia',"มีอา's place"]);assert.equal(host.sharing,'local');assert.equal(await pendingRoom(),'talk');
    // Nobody was let in yet, so after a restart no friends are mentioned.
    switchedOff();await loadHost();await title("มีอา's place is closed");
  });
  await check('A set-up that was interrupted goes on with the form',async()=>{
    host={...fresh(),running:true,ready:true,hasCommunity:true,setupRequired:true,localUrl:'http://127.0.0.1:43129'};owned=false;await loadHost();await title('Make a place for your friends');
    // The computer was off in between: files are there, but nobody's place.
    switchedOff();await page.evaluate(()=>localStorage.clear());await loadHost();await title('What do you want to do?');assert.equal(await page.locator('.choice').count(),2);assert.equal(await page.locator('.community-list').count(),0);
  });
  await check('A name that gives no @name gets one, seen before it is taken, with one press more and not two',async()=>{
    host={...fresh(),running:true,ready:true,hasCommunity:true,setupRequired:true,localUrl:'http://127.0.0.1:43129'};owned=false;await loadHost();await title('Make a place for your friends');
    const made=calls('host_account');await page.getByLabel('Password',{exact:true}).fill('synthetic-password');await page.getByLabel('Your name',{exact:true}).fill('มีอา');
    await button('Make it').click();await page.locator('#owner-handle').waitFor();const offered=await page.locator('#owner-handle').inputValue();assert.match(offered,/^friend\d{4}$/);assert.equal(calls('host_account'),made);
    await button('Make it').click();await title("มีอา's place is ready");assert.equal(calls('host_account'),made+1);assert.equal(lastAccount.handle,offered);
  });
  assert.deepEqual(report.pageErrors,[]);
} catch(error) { report.fatal=error.stack; console.error(error); }
finally {await save();await browser?.close();await vite?.close();console.log(`Report: ${scratch}/results.json`);}
if(report.fatal || report.assertions.some(x=>x.status==='FAIL'))process.exitCode=1;
