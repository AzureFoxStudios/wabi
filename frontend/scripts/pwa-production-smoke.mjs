#!/usr/bin/env node
// Exercise the built PWA on a secure-context test origin. Localhost deliberately
// unregisters service workers in Wabi, so it cannot validate production behavior.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, extname, resolve } from 'node:path';
import { chromium } from 'playwright';

const build = resolve(fileURLToPath(new URL('../build/', import.meta.url)));
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.wasm': 'application/wasm' };
// `vary` as the real server (and many a proxy) sends it: without it this check once passed while
// every start without a connection failed.
const { buildId } = JSON.parse(await readFile(join(build, 'precache-manifest.json'), 'utf8'));
const nextId = 'f'.repeat(buildId.length);
/** From here on the server hands out the next version: the same files under another name. */
let updated = false;
const send = (body, type) => updated && /html|javascript/.test(type) ? body.toString('utf8').replaceAll(buildId, nextId) : body;
const server = createServer(async (request, response) => {
  const pathname = decodeURIComponent(new URL(request.url, 'http://wabi.test').pathname);
  const candidate = resolve(build, `.${pathname}`);
  if (!candidate.startsWith(`${build}/`) && candidate !== build) {
    response.writeHead(403).end();
    return;
  }
  try {
    const body = await readFile(candidate === build ? join(build, 'index.html') : candidate);
    const contentType = candidate === build ? 'text/html' : types[extname(candidate)] || 'application/octet-stream';
    response.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-store', vary: 'origin, accept-encoding' }).end(send(body, contentType));
  } catch {
    if (request.headers.accept?.includes('text/html')) {
      response.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }).end(send(await readFile(join(build, 'index.html')), 'text/html'));
    } else {
      response.writeHead(404).end();
    }
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://wabi.test:${server.address().port}`;
let browser;
try {
  browser = await chromium.launch({
    headless: false,
    executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || '/usr/bin/chromium-browser',
    args: [
      '--host-resolver-rules=MAP wabi.test 127.0.0.1',
      `--unsafely-treat-insecure-origin-as-secure=${origin}`,
      '--no-proxy-server'
    ]
  });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  const result = await page.evaluate(async () => {
    const registration = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Service worker did not activate')), 60000))
    ]);
    const manifest = await fetch('/manifest.webmanifest').then(response => response.json());
    const cacheKeys = await caches.keys();
    return { activeScript: registration.active?.scriptURL, manifestName: manifest.name, display: manifest.display, cacheKeys };
  });
  assert.match(result.activeScript, /\/sw\.js\?v=/);
  assert.equal(result.manifestName, 'Wabi');
  assert.equal(result.display, 'standalone');
  assert.ok(result.cacheKeys.some(key => key.startsWith('shell-cache-')), 'PWA shell cache exists');
  const precache = await page.evaluate(async () => fetch('/precache-manifest.json').then(response => response.json()));
  assert.ok(precache.assets.length > 100, 'static build listed lazy application assets');
  // The 3D engine and the STEP/IGES reader are downloaded when somebody opens a model, not at the first visit.
  const reader = precache.onDemand.find(path => /\/occt-import-js[^/]*\.wasm$/.test(path));
  assert.ok(reader, 'the build names the STEP/IGES reader as loaded on demand');
  assert.deepEqual(precache.onDemand.filter(path => precache.assets.includes(path)), [], 'nothing on demand is in the first download');
  // The first navigation can finish before the worker takes control. Reload
  // through the worker so the entry JS/CSS is cached, then prove it loads when
  // the test origin is unreachable.
  await page.reload({ waitUntil: 'load' });
  const { assetCount, unvisitedAsset } = await page.evaluate(async (assets) => {
    const assetCache = (await caches.keys()).find(key => key.startsWith('app-assets-'));
    const loaded = new Set(performance.getEntriesByType('resource').map(entry => new URL(entry.name).pathname));
    return {
      assetCount: assetCache ? (await (await caches.open(assetCache)).keys()).length : 0,
      unvisitedAsset: assets.find(path => path.endsWith('.js') && !loaded.has(path))
    };
  }, precache.assets);
  assert.equal(assetCount, precache.assets.length, 'all lazy application assets were cached');
  const stored = async () => page.evaluate(async path => !!(await caches.match(path)), reader);
  assert.equal(await stored(), false, 'the STEP/IGES reader is not stored at the first visit');
  assert.equal(await page.evaluate(async path => (await (await fetch(path)).arrayBuffer()).byteLength > 1_000_000, reader), true);
  for (let tries = 0; tries < 40 && !await stored(); tries++) await page.waitForTimeout(50);
  assert.equal(await stored(), true, 'once used, it is there offline as well');
  assert.ok(unvisitedAsset, 'a lazy chunk had not yet been visited');
  await context.setOffline(true);
  // A file counts as missing when it never arrived. The browser may break off one request for a
  // script and ask again; what it said the first time is in the message and in the log.
  const failedAssets = new Map(), arrivedAssets = new Set();
  const isAsset = request => new URL(request.url()).pathname.startsWith('/_app/immutable/');
  page.on('requestfailed', request => {
    if (isAsset(request)) failedAssets.set(request.url(), request.failure()?.errorText ?? 'no reason given');
  });
  page.on('requestfinished', request => { if (isAsset(request)) arrivedAssets.add(request.url()); });
  const offlineResponse = await page.reload({ waitUntil: 'load' });
  assert.equal(offlineResponse?.status(), 200, 'offline navigation returns the cached app shell');
  const missingAssets = () => [...failedAssets].filter(([url]) => !arrivedAssets.has(url)).map(([url, reason]) => `${url}: ${reason}`);
  for (let waited = 0; waited < 5000 && missingAssets().length; waited += 100) await page.waitForTimeout(100);
  if (failedAssets.size) console.log('Offline requests that failed at first:', JSON.stringify([...failedAssets]));
  assert.deepEqual(missingAssets(), [], 'the offline shell loaded its application assets');
  const unvisitedOfflineStatus = await page.evaluate(async (path) => (await fetch(path)).status, unvisitedAsset);
  assert.equal(unvisitedOfflineStatus, 200, 'an unvisited lazy chunk loads from cache offline');
  assert.ok(await page.locator('body').innerText(), 'offline shell rendered');
  // The page says that it runs. Until then the next start would ask the server first.
  const saidItRuns = () => page.evaluate(async () => !(await caches.match('/.wabi-opened')));
  for (let waited = 0; waited < 15_000 && !await saidItRuns(); waited += 250) await page.waitForTimeout(250);
  assert.ok(await saidItRuns(), 'the page told the worker that this version runs');
  // A new version on the server: Wabi opens from the device as it is, fetches the new one behind it,
  // offers it, and opens with it the next time.
  updated = true;
  await context.setOffline(false);
  const opened = () => page.evaluate(() => document.querySelector('meta[name="wabi-version"]')?.content);
  await page.reload({ waitUntil: 'load' });
  assert.equal(await opened(), buildId, 'the start does not wait for the new version');
  await page.locator('.pwa-update').waitFor({ timeout: 90_000 });
  assert.equal(await opened(), buildId, 'nobody is moved to the new version while they use Wabi');
  await context.setOffline(true);
  await page.reload({ waitUntil: 'load' });
  assert.equal(await opened(), nextId, 'the next start has the new version, without a signal too');
  assert.ok(await page.locator('body').innerText(), 'the new version rendered');
  console.log('PASS: installable PWA, offline application assets and a new version behind the open one', JSON.stringify({ ...result, assetCount }));
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
