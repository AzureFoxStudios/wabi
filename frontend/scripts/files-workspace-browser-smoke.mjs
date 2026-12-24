// GF07: rendered current Files UI/session/API helpers, synthetic Lore HTTP only.
// No Authority, Lore service, accounts, passwords, or product modules are changed.
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, appendFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { appPage, createServer } from './browser-check-setup.mjs';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = await mkdtemp('/tmp/wabi-files-gf07-');
const results = [], requests = [], consoleErrors = [], pageErrors = [], screenshots = [];
let vite, browser, page;
const fixture = { listErrors: new Set(), blobErrors: new Set(), repoMode: 'ok', scope: 'A', gate: null, uploaded: new Map(), uploadErrors: new Set() };
const contents = {
  'README.md': '# Synthetic Alpha\n\nGF07 fixture content, not external Lore data.',
  'docs/deep/guide & notes.md': '# Nested guide\n\nEncoded nested path fixture.',
  'bundle.bin': 'GF07 synthetic binary download\n',
  'logo.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><rect width="160" height="100" fill="#157f70"/><text x="20" y="55" fill="white">GF07 fixture</text></svg>',
  'beta.md': '# Synthetic Beta\n\nSecond space only.'
};
const files = id => {
  const base = id === 101 ? ['README.md', 'docs/deep/guide & notes.md', 'bundle.bin', 'logo.svg'] : ['beta.md'];
  const extra = [...(fixture.uploaded.get(id) || [])];
  return base.concat(extra).map(path => ({ path, size: Buffer.byteLength(contents[path] ?? ''), status: 'clean', etag: `synthetic-${path}` }));
};
const boundaries = `
import { writable } from 'svelte/store';
export const currentChannel=writable('ch_65');
export const channels=writable([{id:'ch_65',name:'Alpha synthetic',type:'lore'},{id:'ch_66',name:'Beta synthetic',type:'lore'}]);
// Signed in, with the Lore rights that /my-access below names.
export const currentUser=writable({id:'user-1',dbUserId:1,highestRole:'member',isRegistered:true});
export const activeServerUrl=writable(location.origin+'/A');
let generation=0, scope='A'; const listeners=new Set();
export const getServerUrl=()=>location.origin+'/'+scope;
export const normalizeServerUrl=x=>x;
export const getAuthToken=()=> 'gf07-synthetic-not-a-credential';
export const getStoredDbUserId=()=>scope==='A'?1:2;
export const authSessionGeneration=()=>generation;
export const onAuthSessionCleared=()=>()=>{};
export const tryRefresh=async()=>false;
export const ensureFreshAccessToken=async()=>getAuthToken();
export const getSocket=()=>null;
export const captureGroupAccess=()=>{const old=generation;return ()=>old===generation};
export const groupMembership={onContextChanged:fn=>{listeners.add(fn);return ()=>listeners.delete(fn)},onRevoked:()=>()=>{}};
export const showToast=(message,kind)=>{window.__toasts.push({message,kind})};
window.__toasts=[];
window.__scopeChange=()=>{scope='B';generation++;activeServerUrl.set(location.origin+'/B');currentUser.set({id:'user-2',dbUserId:2,highestRole:'member',isRegistered:true});for(const fn of listeners)fn([])};
`;
const entry = `import '${appPage}'; import { mount } from 'svelte'; import { stageHeader } from '/src/lib/stageHeader.ts'; import { selectWorkspaceView } from '/src/lib/workspaceNavigationState.ts'; import Files from '/src/lib/components/FilesWorkspace.svelte'; mount(Files,{target:document.querySelector('#fixture')}); selectWorkspaceView('files'); stageHeader.subscribe(value=>{window.__stageHeader=value;}); window.__mounted=true;`;
// What each module takes from the fixture above; its other exports stay the real ones.
const boundaryNames = {
  socket: 'currentChannel, channels, currentUser', socketConnection: 'getSocket', serverUrl: 'getServerUrl, normalizeServerUrl, activeServerUrl',
  authSession: 'getAuthToken, getStoredDbUserId, authSessionGeneration, onAuthSessionCleared',
  groupAccess: 'captureGroupAccess, groupMembership', toast: 'showToast', 'api/authRefresh': 'tryRefresh, ensureFreshAccessToken'
};
function plugin() { return {
  name: 'files-gf07-synthetic-boundaries', enforce: 'pre',
  resolveId(id, importer) {
    if (id === '/__files_entry.js') return '\0files-entry';
    if (id === '$app/environment') return '\0files-environment';
    if (id === '/__files_boundaries.js') return '\0files-boundaries';
    if (importer?.startsWith('\0files-boundary:')) return;
    let path = id;
    if (id.startsWith('.') && importer && !importer.startsWith('\0')) path = fileURLToPath(new URL(id, `file://${importer}`));
    path = path.replace(root + 'src/lib/', '').replace(/^\$lib\//, '').replace(/\.ts$/, '');
    if (path in boundaryNames) return `\0files-boundary:${path}`;
  },
  load(id) {
    if (id === '\0files-entry') return entry;
    if (id === '\0files-boundaries') return boundaries;
    const name = id.startsWith('\0files-boundary:') && id.split(':')[1];
    if (name) return `export * from '/src/lib/${name}.ts'; export { ${boundaryNames[name]} } from '/__files_boundaries.js';`;
    if (id === '\0files-environment') return 'export const browser=true,dev=true,building=false;';
  },
  configureServer(server) {
    server.middlewares.use((req,res,next)=>{
      if (req.url === '/favicon.ico') { res.statusCode=204; return res.end(); }
      if (req.url !== '/__files_gf07') return next();
      res.setHeader('Content-Type','text/html; charset=utf-8');
      res.end(`<!doctype html><title>GF07 Files — synthetic Lore fixture</title><style>
      :root{--space-1:4px;--space-2:8px;--space-3:12px;--space-4:16px;--radius-sm:4px;--font-size-xs:12px;--font-size-sm:14px;--font-size-lg:20px;--text-muted:#a9b2c1;--text-secondary:#d2d8e2;--text-heading:#eef3fa;--accent-primary:#338fce;--surface-sunken:#18202d;--surface-raised:#283246;--surface-base:#202938;--duration-fast:120ms;--ease-out:ease-out}*{box-sizing:border-box}body{margin:0;background:#202938;color:#eef3fa;font:14px system-ui}#label{height:32px;padding:6px 12px;background:#3b3148}#fixture{height:calc(100vh - 32px)}</style><div id="label">Synthetic Lore HTTP fixture — real Files component/session, NOT external integration</div><div id="fixture"></div><script type="module" src="/__files_entry.js"></script>`);
    });
  }
}; }
async function shot(name) { const path=`${scratch}/${name}.png`; await page.screenshot({path}); screenshots.push(path); return path; }
async function check(name, fn) {
  try { await fn(); results.push({name,status:'PASS'}); }
  catch(error) { results.push({name,status:'FAIL',error:error.message,dom:await page.locator('#fixture').innerText(),picker:await picker().getAttribute('aria-label',{timeout:500}).catch(()=>null),screenshot:await shot(`failure-${results.length+1}`)}); }
  await writeFile(`${scratch}/results.json`,JSON.stringify({results,screenshots,requests,consoleErrors,pageErrors},null,2));
  console.log(`${results.at(-1).status}: ${name}${results.at(-1).error?' — '+results.at(-1).error:''}`);
}
// The Upload button sits in the app's stage header, which this page does not draw: check 20 presses
// the action the workspace gives that header.
// Rows of the open folder, or of the search results: folder rows open the folder, file rows the preview.
const row = name => page.locator('.files-row').filter({has:page.locator('.files-row__name').getByText(name,{exact:true})});
const fileButton = row;
const picker = () => page.getByRole('button',{name:/^Choose a space: /});
async function chooseSpace(name) { await picker().click(); await page.getByRole('menu',{name:'Choose a space',exact:true}).getByRole('menuitemradio',{name}).click(); await page.getByRole('button',{name:`Choose a space: ${name}`,exact:true}).waitFor(); }
const allSpaces = 'All spaces';
const search = () => page.getByRole('searchbox',{name:'Search files in this space',exact:true});
const fileInput = () => page.locator('.files-host input[type=file]');
const searchAll = () => page.getByRole('searchbox',{name:'Search files in every space',exact:true});
// Notices say what happened in plain words and log the cause; both must be there.
// The browser reports a console line on its own channel, so it can arrive just after the notice is seen: wait for it.
const logged = async text => {
  const until=Date.now()+5000;
  while(!consoleErrors.some(line=>line.includes(text))&&Date.now()<until)await new Promise(done=>setTimeout(done,25));
  assert.ok(consoleErrors.some(line=>line.includes(text)),`the console names the cause: ${text}`); consoleErrors.length=0;
};
async function reset() {
  fixture.listErrors.clear();fixture.blobErrors.clear();fixture.repoMode='ok';fixture.gate=null;
  await page.goto(`${origin}/__files_gf07`); await page.getByRole('region',{name:/^File list/}).waitFor();
  await fileButton('README.md').waitFor();
}
let origin;
try {
  vite=await createServer({root,cacheDir:`${scratch}/vite-cache`,configFile:false,resolve:{alias:{$lib:root+'src/lib'}},server:{host:'127.0.0.1',port:0,open:false},plugins:[plugin(),svelte({configFile:false})]});
  await vite.listen();origin=`http://127.0.0.1:${vite.httpServer.address().port}`;
  browser=await chromium.launch({headless:false,executablePath:process.env.WABI_SMOKE_CHROMIUM_PATH||'/usr/bin/chromium-browser'});
  page=await browser.newPage({viewport:{width:1440,height:900},acceptDownloads:true});page.setDefaultTimeout(8000); page.setDefaultNavigationTimeout(90_000);
  page.on('pageerror',err=>pageErrors.push(err.message));
  page.on('console',msg=>{if(msg.type()==='error')consoleErrors.push(msg.text())});
  await page.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(url.origin!==origin) throw new Error('Unexpected nonfixture network: '+url.href);
    if(/\/api\/addons\/lore\/my-access$/.test(url.pathname)) return route.fulfill({json:{capabilities:['lore.stage']}});
    const match=url.pathname.match(/^\/(A|B)\/api\/addons\/lore\/repos\/(\d+)(?:\/files(?:\/(.+))?)?$/);
    if(!match) return route.continue();
    const [,scope,idText,encoded]=match,id=Number(idText),isList=url.pathname.endsWith('/files');
    const path=encoded?decodeURIComponent(encoded):null;
    requests.push({scope,id,path,kind:path?'blob':isList?'list':'repo',method:route.request().method()});
    await appendFile(`${scratch}/requests.jsonl`,JSON.stringify(requests.at(-1))+'\n');
    const send=(status,body)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});
    if(fixture.gate?.matches({scope,id,path,isList})) { const gate=fixture.gate;gate.seen=true;await gate.promise; }
    if(route.request().method()==='PUT') {
      if(fixture.uploadErrors.has(path))return send(500,{error:'Synthetic upload failure'});
      const body = Buffer.from(route.request().postDataBuffer() || []).toString('utf8');
      contents[path]=body;
      if(!fixture.uploaded.has(id))fixture.uploaded.set(id,[]);
      if(!fixture.uploaded.get(id).includes(path))fixture.uploaded.get(id).push(path);
      return send(200,{revision:{id:'synthetic-rev',message:'',author:1,createdAt:1},file:{path,size:Buffer.byteLength(body),status:'clean',etag:`synthetic-upload-${path}`},etag:`synthetic-upload-${path}`});
    }
    if(path) {
      if(fixture.blobErrors.has(path))return send(500,{error:'Synthetic blob failure'});
      return route.fulfill({status:200,contentType:path.endsWith('.svg')?'image/svg+xml':path.endsWith('.bin')?'application/octet-stream':'text/plain',body:contents[path]||'STALE synthetic bytes'});
    }
    if(isList) {
      if(fixture.listErrors.has(id))return send(500,{error:'Synthetic listing failure'});
      return send(200,files(id));
    }
    if(fixture.repoMode==='unavailable')return send(503,{error:'Optional Lore service unavailable (synthetic)'});
    if(fixture.repoMode==='absent')return send(404,{error:'No connected repository (synthetic)'});
    return send(200,{channel_id:id,repo_name:`synthetic-${id}`,created_by:1,created_at:1,class:'native'});
  });
  await reset(); // a harness that does not mount fails here, once
  await check('01 rendered listing and two synthetic spaces',async()=>{await reset();await picker().click();assert.deepEqual(await page.getByRole('menuitemradio').locator('.w-menu__label').allTextContents(),['Alpha synthetic','Beta synthetic',allSpaces]);await page.keyboard.press('Escape');assert.equal(await page.locator('.files-rows > li').count(),4);await shot('01-listing');});
  await check('02 nested folders and encoded path text preview',async()=>{
    await row('docs').click();await row('deep').click();await fileButton('guide & notes.md').click();
    await page.getByRole('heading',{name:'Nested guide',exact:true}).waitFor();assert.ok(requests.some(r=>r.path==='docs/deep/guide & notes.md'));assert.equal(await page.getByRole('navigation',{name:'Folder path',exact:true}).locator('[aria-current=page]').innerText(),'deep');await shot('02-nested-preview');
  });
  await check('03 local filter and clear restore rows',async()=>{await search().fill('bundle');await fileButton('bundle.bin').waitFor();assert.equal(await page.locator('.files-row').count(),1);await search().fill('');await page.getByRole('button',{name:'Alpha synthetic',exact:true}).click();await fileButton('README.md').waitFor();});
  await check('04 rendered image decodes and close revokes blob URL',async()=>{await fileButton('logo.svg').click();const image=page.locator('.files-image img');await image.waitFor();await page.waitForFunction(()=>document.querySelector('.files-image img')?.naturalWidth===160);const url=await image.getAttribute('src');await shot('04-image');await page.getByRole('button',{name:'Close preview',exact:true}).click();assert.equal(await page.evaluate(async url=>{try{await fetch(url);return false}catch{return true}},url),true);});
  await check('05 unsupported preview downloads actual matching bytes',async()=>{await fileButton('bundle.bin').click();await page.getByText('No inline preview for this file.',{exact:true}).waitFor();const ready=page.waitForEvent('download');await page.getByRole('button',{name:'Download',exact:true}).click();const download=await ready;assert.equal(download.suggestedFilename(),'bundle.bin');assert.equal((await readFile(await download.path(),'utf8')),contents['bundle.bin']);await shot('05-download');});
  await check('06 preview error and rendered retry recover',async()=>{fixture.blobErrors.add('README.md');await fileButton('README.md').click();await page.locator('.files-preview [role=alert]').filter({hasText:'Couldn’t open this file'}).waitFor();await logged('Synthetic blob failure');await shot('06-preview-error');fixture.blobErrors.clear();await page.locator('.files-preview').getByRole('button',{name:'Retry',exact:true}).click();await page.getByRole('heading',{name:'Synthetic Alpha',exact:true}).waitFor();});
  await check('07 listing error and retry recover without empty success',async()=>{await reset();fixture.listErrors.add(102);await chooseSpace('Beta synthetic');await page.locator('.files-list [role=alert]').filter({hasText:'Couldn’t load the files'}).waitFor();await logged('Synthetic listing failure');assert.equal(await page.locator('.files-row').count(),0);assert.equal(await page.getByText('This folder is empty').count(),0);await shot('07-list-error');fixture.listErrors.clear();await page.locator('.files-list').getByRole('button',{name:'Retry',exact:true}).click();await fileButton('beta.md').waitFor();});
  await check('08 cross-space search renders both paths',async()=>{await reset();await chooseSpace(allSpaces);await searchAll().fill('.md');await searchAll().press('Enter');await page.waitForFunction(()=>document.querySelectorAll('.files-row--result').length===3);await shot('08-search');});
  await check('09 cross-space search opens result in correct space',async()=>{await page.locator('.files-row--result').filter({hasText:'beta.md'}).click();await page.getByRole('heading',{name:'Synthetic Beta',exact:true}).waitFor();assert.equal(await picker().getAttribute('aria-label'),'Choose a space: Beta synthetic');});
  await check('10 partial search warning and retry restore results',async()=>{await reset();fixture.listErrors.add(102);await chooseSpace(allSpaces);await page.getByRole('searchbox').fill('.md');await page.getByRole('searchbox').press('Enter');await page.getByRole('status').filter({hasText:'Some spaces couldn’t be searched'}).waitFor();await logged('Partial results');assert.equal(await page.locator('.files-row--result').count(),2);await shot('10-partial-search');fixture.listErrors.clear();await page.getByRole('button',{name:'Retry',exact:true}).click();await page.waitForFunction(()=>document.querySelectorAll('.files-row--result').length===3);});
  await check('11 failed search and retry are distinct from no matches',async()=>{fixture.listErrors.add(101);fixture.listErrors.add(102);await page.getByRole('searchbox').press('Enter');await page.getByRole('alert').filter({hasText:'The search didn’t finish'}).waitFor();await logged('Search failed:');assert.equal(await page.locator('.files-row--result').count(),0);fixture.listErrors.clear();await page.getByRole('button',{name:'Retry',exact:true}).click();await page.waitForFunction(()=>document.querySelectorAll('.files-row--result').length===3);});
  await check('12 cross-space no-match message',async()=>{await page.getByRole('searchbox').fill('nothing-matches-gf07');await page.getByRole('searchbox').press('Enter');await page.getByText('No matches for “nothing-matches-gf07”.',{exact:true}).waitFor();});
  await check('13 delayed old preview cannot replace new space',async()=>{await reset();let release;fixture.gate={matches:r=>r.path==='README.md',seen:false,promise:new Promise(r=>release=r)};await fileButton('README.md').click();await page.getByRole('status').filter({hasText:'Loading preview…'}).waitFor();for(let n=0;n<100&&!fixture.gate.seen;n++)await new Promise(r=>setTimeout(r,20));assert.equal(fixture.gate.seen,true);await chooseSpace('Beta synthetic');await fileButton('beta.md').click();await page.getByRole('heading',{name:'Synthetic Beta',exact:true}).waitFor();const completed=page.waitForResponse(r=>r.url().includes('/101/files/README.md'));release();fixture.gate=null;await (await completed).finished();await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));assert.equal(await page.getByRole('heading',{name:'Synthetic Alpha',exact:true}).count(),0);await shot('13-channel-scope');});
  await check('14 context transition clears visible old data and preview',async()=>{await reset();await fileButton('README.md').click();await page.getByRole('heading',{name:'Synthetic Alpha',exact:true}).waitFor();await page.evaluate(()=>window.__scopeChange());await page.getByRole('alert').filter({hasText:'Could not load spaces'}).waitFor();await logged('Your context changed. Reload files.');assert.equal(await page.locator('.files-row').count(),0);assert.equal(await page.getByRole('heading',{name:'Synthetic Alpha',exact:true}).count(),0);await shot('14-context-retired');});
  await check('15 context retry reloads same-channel files in new scope',async()=>{await page.getByRole('button',{name:'Retry',exact:true}).click();await fileButton('README.md').waitFor();assert.ok(requests.some(r=>r.scope==='B'&&r.kind==='list'));await shot('15-context-retry');});
  await check('15b single Retry fully recovers new-scope listing',async()=>{assert.equal(await page.locator('.files-workspace [role=alert]').count(),0);assert.equal(await page.locator('.files-list').getByRole('button',{name:'Retry',exact:true}).count(),0);assert.deepEqual(consoleErrors,[]);await shot('15b-recovered');});
  await check('16 optional dependency unavailable is an honest error',async()=>{await reset();fixture.repoMode='unavailable';await page.reload();await page.getByRole('alert').filter({hasText:'Could not load spaces'}).waitFor({timeout:20000});await logged(' synthetic: Optional Lore service unavailable (synthetic) (+1 more)'); /* the space that answers first is named */assert.equal(await page.getByText('No connected spaces yet',{exact:true}).count(),0);await shot('16-unavailable');});
  await check('17 optional dependency recovery through Retry',async()=>{fixture.repoMode='ok';await page.getByRole('button',{name:'Retry',exact:true}).click();await fileButton('README.md').waitFor();});
  await check('18 absent repository shows connected-space guidance',async()=>{fixture.repoMode='absent';await page.reload();await page.getByRole('heading',{name:'No connected spaces yet',exact:true}).waitFor();await page.getByText(/Open the Code view on a lore channel/).waitFor();await shot('18-absent');});
  await check('19 mobile Files controls stay within viewport',async()=>{await reset();await page.setViewportSize({width:390,height:844});await shot('19-mobile');const box=await picker().boundingBox();assert.ok(box.x>=0&&box.x+box.width<=390,'space picker fits 390px viewport');assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);await page.setViewportSize({width:1440,height:900});});
  await check('20 upload completes and refreshed listing shows the file',async()=>{await reset();const chooser=page.waitForEvent('filechooser');await page.evaluate(()=>window.__stageHeader.actions.find(action=>action.accessibleName==='Upload').onSelect());await (await chooser).setFiles({name:'brand-new.md',mimeType:'text/markdown',buffer:Buffer.from('# Brand new upload\n')});await fileButton('brand-new.md').waitFor();assert.ok(requests.some(r=>r.method==='PUT'&&r.path==='brand-new.md'),'upload PUT recorded');assert.equal(await page.locator('.files-job--done').count(),1);await shot('20-upload');});
  await check('20b failed upload keeps honest error and Retry completes',async()=>{fixture.uploadErrors.add('failing.md');await fileInput().setInputFiles({name:'failing.md',mimeType:'text/markdown',buffer:Buffer.from('# Failing upload\n')});await page.locator('.files-job--error').waitFor();assert.match(await page.locator('.files-job--error .files-job__state').innerText(),/^Failed$/);assert.ok(await page.evaluate(()=>window.__toasts.some(t=>t.kind==='error'&&t.message==='failing.md: Synthetic upload failure')),'the toast names the cause');await shot('20b-upload-error');fixture.uploadErrors.delete('failing.md');await page.locator('.files-job--error').getByRole('button',{name:'Retry',exact:true}).click();await fileButton('failing.md').waitFor();assert.equal(await page.locator('.files-job--error').count(),0);await shot('20c-upload-retry');});
  await check('21 no uncaught browser exceptions',async()=>{assert.deepEqual(pageErrors,[]);});
} catch(error) {
  results.push({name:'HARNESS',status:'FAIL',error:error.stack});console.error(error);
  if(page)await shot('harness-failure').catch(()=>{});
} finally {
  await browser?.close();await vite?.close();
  const summary={fixture:'Synthetic Lore HTTP, real FilesWorkspace/filesWorkspaceSession/api/lore; not external Lore integration',scratch,origin,passed:results.filter(r=>r.status==='PASS').length,failed:results.filter(r=>r.status==='FAIL').length,results,screenshots,requests,consoleErrors,pageErrors};
  await writeFile(`${scratch}/results.json`,JSON.stringify(summary,null,2));console.log(JSON.stringify(summary,null,2));
  if(summary.failed)process.exitCode=1;
}
