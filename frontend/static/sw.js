// Wabi Custom Service Worker — no third-party dependencies
// Replaces vite-plugin-pwa / workbox
//
// Wabi opens from the copy on the device. A new version is fetched behind it, without hurry, and is
// used at the next start. Files somebody may close again always ask the server first.
// docs/frontend/custom-service-worker.md

// Old upload/whiteboard responses are purged when this worker activates.
// The static build fills these markers with a content-derived ID and the full
// immutable asset list. A missing build step must not claim offline readiness.
const BUILD_ID = 'unversioned';
const APP_PRECACHE_URLS = [];
/**
 * The server answers with `Vary: Origin`, and a browser sends that header for scripts but not for
 * the copies made here. Without this no script was ever found in the cache: a start without a
 * connection stayed empty, and each later visit asked the server for every file. Only for build
 * files, which are the same for everybody.
 */
const ANY_COPY = { ignoreVary: true };
/**
 * The page's `wabi-breaks-older` number, filled in by the build. When the server hands out a page with
 * a higher one, this version can no longer talk to it: the next start asks the server first.
 */
const BREAKS_OLDER = 0;
const SHELL_CACHE = `shell-cache-${BUILD_ID}`;
const APP_ASSET_CACHE = `app-assets-${BUILD_ID}`;

/**
 * Copies of uploaded files, so that a photo that did not change is not sent again. A copy is shown
 * only after the server has just said, for this request, that the file may still be opened and is the
 * same. It is deleted when the server refuses the file, when the message is deleted while the app is
 * open, at every sign-out and with every update of the app. The rest is only thrown away in time: a
 * file nobody asks for again leaves with the limits below. Kept under the address without its signed
 * part, which is a key and is not stored.
 */
const MEDIA_CACHE = 'media-cache-v5';
const MEDIA_FILE_BYTES = 16 * 1024 * 1024;
const MEDIA_ALL_BYTES = 128 * 1024 * 1024;
const MEDIA_ALL_FILES = 500;
const MEDIA_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const SMALL = '?size=small';
/** Goes up when copies are deleted: a copy still on its way then is not kept. */
let mediaCleared = 0;
/** Bytes kept since the limits were last checked. Unknown after a start, so the first copy checks them. */
let mediaUnchecked = Infinity;
let mediaChecking = false;

/** Static assets safe to precache (same-origin, no auth). */
const SHELL_PRECACHE_URLS = [
  '/offline.html',
  '/manifest.webmanifest',
  '/favicon.png',
  '/wabi-logo-boot.webp',
];

/**
 * Notes of this worker about its own copy of the start page, kept beside it because a worker is
 * stopped between two uses.
 */
/** When the server last handed out this same version, in ms. */
const SEEN = '/.wabi-seen';
/** The copy was opened and the app has not said yet that it runs. One mark for each page. */
const OPENED = '/.wabi-opened';
const OPENED_OPENING = '/.wabi-opened-opening';
/** Why the server comes first: `wabi-too-old` or `wabi-sign-in-first`, which is also what the pages are told. */
const ASK_FIRST = '/.wabi-ask-first';
/** After two weeks away the old version may no longer fit the server. */
const COPY_GOOD_FOR_MS = 14 * 24 * 60 * 60 * 1000;
/** With a copy at hand, how long a start may wait for the server when it has to ask first. */
const PATIENCE_MS = 10_000;

/**
 * The page tells on this channel, every second, that it needs the line for itself (keepLineFree in
 * src/lib/pwa/quietPage.ts): `busy` while it opens or somebody signs in, `call` in a call.
 */
const lineTaken = { busy: 0, call: 0 };
if (typeof BroadcastChannel !== 'undefined') {
  new BroadcastChannel('wabi-line').onmessage = ({ data }) => { if (data in lineTaken) lineTaken[data] = Date.now() + 3000; };
}
/**
 * A page that never gets done may be the broken version itself, so the next one waits for it only this
 * long in all. With the pause at the start it has to leave Firefox time to fetch something: that stops
 * a worker after about a minute, and the next try begins with all its patience again.
 */
let patience = 20_000;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function lineFree() {
  while (Date.now() < lineTaken.call || (patience > 0 && Date.now() < lineTaken.busy)) {
    if (Date.now() >= lineTaken.call) patience -= 500;
    await pause(500);
  }
}

// ---------------------------------------------------------------------------
// Install — the whole version, or nothing
// ---------------------------------------------------------------------------
self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      if (BUILD_ID === 'unversioned' || APP_PRECACHE_URLS.length === 0) {
        throw new Error('Static build did not provide an offline asset list');
      }
      const shell = await caches.open(SHELL_CACHE);
      const app = await caches.open(APP_ASSET_CACHE);
      // An update begins while somebody is just opening Wabi. That goes first.
      if (self.registration.active) await pause(8000);
      const putRequired = async (cache, path) => {
        if (await cache.match(path, ANY_COPY)) return;
        // Most files are the same in the version before.
        const had = cache === app && await caches.match(path, ANY_COPY);
        if (had && !isPageInsteadOfAsset(had)) return void await cache.put(path, had);
        await lineFree();
        const ask = (mode) => fetch(new Request(path, { cache: mode, credentials: 'same-origin', priority: 'low' }));
        // A build file never changes under its name, so what the page has just loaded is not loaded
        // again. A page stored there by an older server (see below) is.
        let response = await ask(cache === app ? 'default' : 'reload');
        if (cache === app && isPageInsteadOfAsset(response)) response = await ask('reload');
        if (cache === app && isPageInsteadOfAsset(response)) throw new Error(`Cannot precache ${path}: a page came instead`);
        if (!response.ok || response.type !== 'basic') throw new Error(`Cannot precache ${path}: ${response.status}`);
        await cache.put(path, response);
      };
      // A failed file leaves the version before and its complete copy active. What has arrived stays,
      // so the next try goes on from there: Chrome gives a worker five minutes for all of this, Firefox one.
      // One at a time on a slow line, up to four where they come quickly.
      for (const [cache, paths] of [[app, APP_PRECACHE_URLS], [shell, SHELL_PRECACHE_URLS]]) {
        let together = 1;
        for (let index = 0; index < paths.length;) {
          const some = paths.slice(index, index + together), began = Date.now();
          await Promise.all(some.map(path => putRequired(cache, path)));
          index += some.length;
          together = Date.now() - began < 400 ? Math.min(4, together + 1) : 1;
        }
      }
      // The page comes last: a copy with a page is complete. And it has to be the page of these files.
      const page = await fetch(new Request('/', { cache: 'reload', credentials: 'same-origin', redirect: 'manual' }));
      if (!isStartPage(page) || !(await page.clone().text()).includes(BUILD_ID)) throw new Error('The server hands out another version by now');
      await shell.put('/', page);
      await note(shell, SEEN);
      // Left there when the server went back to a version this device had before.
      await Promise.all([shell.delete(ASK_FIRST), shell.delete(OPENED), shell.delete(OPENED_OPENING)]);
      await self.skipWaiting();
    })()
  );
});

// ---------------------------------------------------------------------------
// Activate — claim all clients immediately, clean up old caches
// ---------------------------------------------------------------------------
self.addEventListener('activate', (event) => {
  event.waitUntil(
    Promise.all([
      self.clients.claim().then(() => tellPages({ type: 'wabi-version', version: BUILD_ID })),
      deleteOldCaches().then(forgetWhatIsNotTheApp),
    ])
  );
});

// ---------------------------------------------------------------------------
// Fetch — routing and caching strategies
// ---------------------------------------------------------------------------
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // Another app shares something into the installed app (share_target in the manifest)
  if (request.method === 'POST' && request.mode === 'navigate' && url.origin === self.location.origin && url.pathname === '/' && url.searchParams.has('wabiShare')) {
    event.respondWith(receiveShare(request));
    return;
  }

  // A file or an answer of the server opened in a tab is no page of the app: it always comes
  // from the server and nothing of it is kept.
  if (request.mode === 'navigate' && url.origin === self.location.origin && (url.pathname.startsWith('/uploads/') || url.pathname.startsWith('/api/'))) {
    event.respondWith(fetch(request).catch(offlineFallbackResponse));
    return;
  }

  // The app's own start page: from the device.
  if (request.mode === 'navigate' && url.origin === self.location.origin && (url.pathname === '/' || url.pathname === '/personal')) {
    event.respondWith(startPageHandler(request, event, url.pathname === '/'));
    return;
  }

  // Every other page — network first, fallback to cached shell or offline page. Some of them need
  // what the server says with them, like the page that gives an AI access. The community itself opens
  // from the device under its own address as well.
  if (request.mode === 'navigate') {
    event.respondWith(communityAddress().then((home) => (url.origin === self.location.origin && placeOf(url.pathname) === placeOf(home)
      ? startPageHandler(request, event, true) : navigationHandler(request, event))));
    return;
  }

  // The cached HTML shell needs its versioned JS/CSS to start offline.
  // These hashed build assets are public and immutable; API and uploads keep
  // their separate network/cache policies below.
  if (request.method === 'GET' && url.origin === self.location.origin && url.pathname.startsWith('/_app/immutable/')) {
    event.respondWith(immutableAssetHandler(request, event));
    return;
  }

  // Revocable capability URLs must reach the Authority on every request.
  if (request.method === 'GET' && url.origin === self.location.origin) {
    if (url.pathname.startsWith('/uploads/')) {
      event.respondWith(uploadHandler(request, event));
      return;
    }
    if (/^\/api\/whiteboard\/boards\/[^/]+\/files\//.test(url.pathname)) {
      event.respondWith(revocableMediaHandler(request));
      return;
    }
  }

  // API routes carry auth, setup state, live channel state, and plugin state.
  // Let the browser hit the network directly so the worker never manufactures
  // local 503s for healthy login/config requests.
  if (url.pathname.startsWith('/api/')) {
    return;
  }

  // Everything else — no caching, pass through
});

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async function immutableAssetHandler(request, event) {
  const cache = await caches.open(APP_ASSET_CACHE);
  // A tab opened before an update may still request an old hashed chunk.
  // Activation retains one prior asset cache for exactly this transition.
  const cached = (await cache.match(request, ANY_COPY)) || (await caches.match(request, ANY_COPY));
  if (cached && !isPageInsteadOfAsset(cached)) return cached;
  // An older server answered a missing file with the page shell and 200, and
  // that page was stored here as the script. Drop it and ask again.
  if (cached) await Promise.all((await caches.keys()).map(async (key) => (await caches.open(key)).delete(request, ANY_COPY)));
  const response = await fetch(request);
  // The server has moved on and the new version is not complete here yet: a screen that was never
  // opened on this device is no longer to be had. The next start then comes from the server.
  if (response.status === 404) event.waitUntil(askServerFirst('wabi-too-old').catch(() => {}));
  if (response.ok && response.type === 'basic' && !isPageInsteadOfAsset(response)) {
    // Not waited for: a full disk must not keep a file from a page that has it already.
    event.waitUntil(cache.put(request, response.clone()).catch(() => {}));
  }
  return response;
}

// Nothing under /_app/immutable/ is an HTML page.
function isPageInsteadOfAsset(response) {
  return (response.headers.get('content-type') || '').toLowerCase().includes('text/html');
}

function isStartPage(response) {
  return response.ok && response.type === 'basic' && isPageInsteadOfAsset(response);
}

async function tellPages(message) {
  for (const client of await self.clients.matchAll({ type: 'window' })) client.postMessage(message);
}

/** Whether this page belongs to a server that no longer works with this version. */
const breaksThisVersion = (page) => Number(/name="wabi-breaks-older" content="(\d+)"/.exec(page)?.[1] ?? 0) > BREAKS_OLDER;

/** A page asks when it is ready to listen, and when somebody comes back to it, unless a new worker is waiting: what it was told before may have been lost. */
async function tellWhatWasMissed(page, version) {
  if (version === BUILD_ID) {
    const why = await (await (await caches.open(SHELL_CACHE)).match(ASK_FIRST))?.text();
    if (why) page.postMessage({ type: why });
  } else if (await caches.has(`shell-cache-${version}`) && await (await caches.open(`shell-cache-${version}`)).match('/')) {
    // It has a copy of its own that this worker took the place of. A page without one is newer than this worker. So may one with a copy be, for a moment: its own worker then corrects this.
    page.postMessage({ type: 'wabi-version', version: BUILD_ID });
  }
}

/** `/Test/` and `/test` name the same place; `/` stays `/`. */
function placeOf(path) {
  return path.replace(/\/+$/, '').toLowerCase() || '/';
}

/** The community's own address, stamped into a page by the server (src/app.html); `/` when it has none. */
function placeIn(page) {
  const found = /__WABI_PLACE__ = "(\/[a-z0-9-]+)"/i.exec(page);
  return found ? placeOf(found[1]) : '/';
}

/** Where the community opens: `/`, or an address of its own (`/test`), which the start page says (src/lib/place.ts). */
async function communityAddress() {
  try {
    const page = await (await caches.open(SHELL_CACHE)).match('/', ANY_COPY);
    return placeIn(await page.text());
  } catch { return '/'; }
}

/** The server's name, colour and icon change, this mark stays. */
const isWabi = (page) => page.includes('data-wabi-theme-color');

/** The next start comes from the server, and the open pages offer it. */
async function askServerFirst(why) {
  await (await caches.open(SHELL_CACHE)).put(ASK_FIRST, new Response(why));
  await tellPages({ type: why });
}

const note = (cache, name) => cache.put(name, new Response(String(Date.now())));

async function mayOpenCopy(cache, answersBack, marker = OPENED) {
  if (await cache.match(ASK_FIRST)) return false;
  // A version that breaks while it starts must not come back again and again.
  if (answersBack && await cache.match(marker)) return false;
  return Date.now() - Number(await (await cache.match(SEEN))?.text()) < COPY_GOOD_FOR_MS;
}

/** `answersBack`: this page says when it runs (tellWorkerItStarted in src/lib/pwa/offlineCopy.ts). */
async function startPageHandler(request, event, answersBack) {
  let copy, cache;
  try {
    cache = await caches.open(SHELL_CACHE);
    copy = await cache.match('/', ANY_COPY);
    if (copy) {
      const address = new URL(request.url);
      const opening = placeOf(address.pathname) === '/' && !address.search && !address.hash && placeIn(await copy.clone().text()) !== '/';
      const marker = opening ? OPENED_OPENING : OPENED;
      if (await mayOpenCopy(cache, answersBack, marker)) {
        // Before the page goes out. Where not even this can be written, nobody would notice a broken copy.
        if (answersBack) await cache.put(marker, new Response(event.resultingClientId || ''));
        event.waitUntil(askForNewerPage(cache).catch(() => {}));
        return copy;
      }
    }
  } catch { /* No storage, or a full one: the server it is. */ }
  if (!copy) return navigationHandler(request, event);
  // "Connected" without a signal: then the copy is better than nothing.
  return Promise.race([navigationHandler(request, event), pause(PATIENCE_MS).then(() => copy.clone())]);
}

/**
 * Behind a start from the copy. The same version: its page is stored anew, since it carries the name
 * and the logo of the server. Another version: the browser fetches its worker by itself.
 */
async function askForNewerPage(cache) {
  await pause(2000);
  const response = await fetch(new Request('/', { cache: 'no-cache', credentials: 'same-origin', redirect: 'manual' }));
  if (response.type === 'opaqueredirect' || response.status === 401 || response.status === 403) return askServerFirst('wabi-sign-in-first');
  if (!isStartPage(response)) return;
  const words = await response.clone().text();
  // Not a page of Wabi: a sign-in page or a "are you human" in front of the server.
  if (!isWabi(words)) return askServerFirst('wabi-sign-in-first');
  if (words.includes(BUILD_ID)) {
    await cache.put('/', response);
    return note(cache, SEEN);
  }
  if (breaksThisVersion(words)) await askServerFirst('wabi-too-old');
}

/** A fresh first page of the same build at `/`, beside a community that answered at its own address (e.g. `/test`). */
async function refreshCanonicalCopy(cache, stamped) {
  try {
    const response = await fetch(new Request('/', { cache: 'no-cache', credentials: 'same-origin', redirect: 'manual' }));
    if (!isStartPage(response)) return;
    const words = await response.clone().text();
    if (!isWabi(words) || breaksThisVersion(words) || !words.includes(BUILD_ID) || placeIn(words) !== stamped) return;
    await cache.put('/', response);
    await note(cache, SEEN);
  } catch { /* The copy already here will do until the server answers. */ }
}

async function navigationHandler(request, event) {
  try {
    const response = await fetch(request);
    // Too many requests for a moment, or the server is away and something in front of it answers. The
    // copy opens Wabi; the answer itself would be a line of code on a white page.
    if (response.status === 429 || response.status >= 502) throw new Error('busy');
    const address = new URL(request.url);
    // The server let the start page through again. The page itself is kept only by the worker it
    // belongs to: a page beside another version's files is an app that opens nowhere without a signal.
    if (isStartPage(response) && address.origin === self.location.origin) {
      const page = response.clone();
      event.waitUntil((async () => {
        const words = await page.clone().text();
        if (!isWabi(words)) return;
        const stamped = placeIn(words);
        const path = placeOf(address.pathname);
        if (path !== '/' && path !== stamped) return;
        const cache = await caches.open(SHELL_CACHE);
        const breaks = breaksThisVersion(words);
        if (!breaks) await cache.delete(ASK_FIRST);
        if (breaks || !words.includes(BUILD_ID)) return;
        const copy = await cache.match('/', ANY_COPY);
        // Still the same version after a long time away: its copy is good again.
        if (copy) await note(cache, SEEN);
        if (path === '/') {
          // The first page now names another place (the setting was turned on, off or renamed): keep
          // the server's own first page under the one address of the app's copy.
          if (!copy || placeIn(await copy.clone().text()) !== stamped) {
            await cache.put('/', page);
            await note(cache, SEEN);
          }
        } else {
          // The community answered at its own address, but this copy was made before it had one.
          const known = copy ? placeIn(await copy.clone().text()) : '/';
          if (known !== stamped) await refreshCanonicalCopy(cache, stamped);
        }
      })().catch(() => {}));
    }
    return response;
  } catch {
    const cache = await caches.open(SHELL_CACHE);
    // Prefer the real app shell if we ever captured it online.
    const shell =
      (await cache.match('/')) ||
      (await cache.match('/index.html')) ||
      (await cache.match(request));
    if (shell) return shell;

    const offline = await cache.match('/offline.html');
    if (offline) return offline;

    // Last resort — styled inline page (should rarely hit if offline.html precached)
    return offlineFallbackResponse();
  }
}

/**
 * Keep what another app shares on this device and open Wabi, which asks for the room
 * (src/lib/share/sharedInbox.ts reads the same database). Any website can send this form too,
 * so it is only ever kept, in a page of its own and never in a frame: nothing here opens it,
 * sends it to the server or picks a room. When it cannot be kept the page says so.
 */
async function receiveShare(request) {
  const open = (result) => Response.redirect(new URL(`/?wabiShare=${result}`, self.location.origin).href, 303);
  if (request.destination === 'iframe' || request.destination === 'frame') return open('failed');
  try {
    const form = await request.formData();
    const words = (name) => { const value = form.get(name); return typeof value === 'string' ? value : ''; };
    const item = {
      id: crypto.randomUUID(), at: Date.now(), title: words('title'), text: words('text'), url: words('url'),
      files: form.getAll('files').filter((entry) => typeof entry !== 'string' && (entry.name || entry.size)),
    };
    await new Promise((resolve, reject) => {
      const opening = indexedDB.open('wabi-shared-in', 1);
      opening.onupgradeneeded = () => opening.result.createObjectStore('items', { keyPath: 'id' });
      opening.onerror = () => reject(opening.error);
      opening.onsuccess = () => {
        const db = opening.result;
        const change = db.transaction('items', 'readwrite');
        change.objectStore('items').put(item);
        change.oncomplete = () => { db.close(); resolve(); };
        change.onabort = () => { db.close(); reject(change.error); };
      };
    });
    return open(item.id);
  } catch {
    return open('failed');
  }
}

function offlineFallbackResponse() {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>Wabi — Offline</title>
<style>html,body{min-height:100%;margin:0;font-family:system-ui,sans-serif;color:#e2e8f0;background:linear-gradient(180deg,#0f172a,#060b14)} .w{min-height:100vh;display:grid;place-items:center;padding:24px;text-align:center} h1{margin:0 0 8px;font-size:1.25rem} p{color:#94a3b8;max-width:28rem;line-height:1.5} button{margin-top:12px;padding:10px 16px;border-radius:10px;border:1px solid #475569;background:#0f172a;color:#e2e8f0}</style>
</head><body><div class="w"><div><h1>You're offline</h1><p>Wabi can't reach the server. Reload when you're back online.</p><button onclick="location.reload()">Try again</button></div></div></body></html>`;
  return new Response(html, {
    status: 503,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

/** An uploaded file: the server is asked every time, and its bytes are sent only when they are new. */
async function uploadHandler(request, event) {
  // A player asks for parts of a file, and some callers want no copy at all.
  if (request.headers.has('range') || request.cache === 'no-store' || request.cache === 'reload') return revocableMediaHandler(request);
  const address = new URL(request.url);
  // The small copy of a photo has other bytes and is kept beside it.
  const photo = address.origin + address.pathname;
  const key = photo + (/[?&]size=small$/.test(address.search) ? SMALL : '');
  const cleared = mediaCleared;
  let cache, kept;
  try {
    cache = await caches.open(MEDIA_CACHE);
    kept = await cache.match(key, ANY_COPY);
  } catch { /* No room or no storage: then every file comes from the server. */ }
  const response = await revocableMediaHandler(request, kept && kept.headers.get('etag'));
  // The server does not have it any more, and nobody deleted it: a copy on this device stays.
  const lost = response.headers.get('x-wabi-file') === 'lost';
  if (kept && (response.status === 304 || lost)) return kept;
  if (cache && mayKeep(response)) {
    event.waitUntil(keepMedia(cache, key, response.clone(), cleared).catch(() => {}));
  } else if (cache && !lost && [401, 403, 404, 410].includes(response.status)) {
    // The answer is about the photo, whichever of the two was asked for.
    event.waitUntil(Promise.all([photo, photo + SMALL].map((address) => cache.delete(address, ANY_COPY))).catch(() => {}));
  } else if (kept && response.ok) {
    event.waitUntil(cache.delete(key, ANY_COPY).catch(() => {}));
  }
  return response;
}

/** The server allows a copy that is checked each time (`no-cache` with an ETag). Older files have none. */
function mayKeep(response) {
  const size = Number(response.headers.get('content-length'));
  return response.status === 200 && response.type === 'basic' && response.headers.has('etag')
    && !/no-store/i.test(response.headers.get('cache-control') || 'no-store')
    && size > 0 && size <= MEDIA_FILE_BYTES;
}

async function keepMedia(cache, key, copy, cleared) {
  await cache.put(key, copy);
  if (cleared !== mediaCleared) {
    await cache.delete(key, ANY_COPY);
    return;
  }
  mediaUnchecked += Number(copy.headers.get('content-length'));
  if (mediaChecking || mediaUnchecked < MEDIA_FILE_BYTES) return;
  mediaChecking = true;
  mediaUnchecked = 0;
  try {
    // Newest first, as far as the limits go. The rest is deleted.
    let bytes = 0, files = 0;
    for (const entry of (await cache.keys()).reverse()) {
      const headers = (await cache.match(entry, ANY_COPY))?.headers;
      bytes += Number(headers?.get('content-length')) || 0;
      files += 1;
      const age = Date.now() - Date.parse(headers?.get('date') || '');
      if (bytes > MEDIA_ALL_BYTES || files > MEDIA_ALL_FILES || !(age < MEDIA_KEEP_MS)) await cache.delete(entry, ANY_COPY);
    }
  } finally {
    mediaChecking = false;
  }
}

/** Delete the copies of these file addresses, or all of them. */
async function forgetMedia(paths) {
  mediaCleared += 1;
  if (!Array.isArray(paths)) {
    await Promise.all((await caches.keys()).filter((key) => key.startsWith('media-cache-')).map((key) => caches.delete(key)));
    return;
  }
  const cache = await caches.open(MEDIA_CACHE);
  await Promise.all(paths.flatMap((path) => [path, path + SMALL]).map((path) => cache.delete(new URL(path, self.location.origin).href, ANY_COPY)));
}

async function revocableMediaHandler(request, etag) {
  try {
    // Never the browser's own copy: only the Authority says whether a file still opens.
    if (!etag) return await fetch(new Request(request, { cache: 'no-store' }));
    // A picture's own request may not carry this header, so it is asked for with one that may.
    const headers = new Headers(request.headers);
    headers.set('If-None-Match', etag);
    return await fetch(new Request(request.url, { headers, cache: 'no-store', mode: 'same-origin', credentials: request.credentials, signal: request.signal }));
  } catch {
    // A cached capability URL may have been revoked while this device was
    // offline, so an unavailable Authority cannot authorize stale bytes.
    return new Response(JSON.stringify({ error: 'Authority unavailable' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
    });
  }
}

/**
 * Keep one prior shell/asset pair for pages opened before an update. Their
 * hashed imports may still be in flight after the new worker claims clients.
 */
async function deleteOldCaches() {
  const keys = await caches.keys();
  // The one before was complete and has a page. An update that was overtaken by the next one has none.
  let previousShell;
  for (const key of keys) if (key.startsWith('shell-cache-') && key !== SHELL_CACHE && await (await caches.open(key)).match('/')) previousShell = key;
  const previousAssets = previousShell?.replace('shell-cache-', 'app-assets-');
  const expectedCaches = [SHELL_CACHE, APP_ASSET_CACHE, previousShell, previousAssets];
  return Promise.all(
    keys
      .filter((key) => !expectedCaches.includes(key))
      .map((key) => caches.delete(key))
  );
}

/**
 * An older version of this file kept whatever was opened in a tab as the start page, private
 * files with their signed address among them, for whoever used the device next.
 */
async function forgetWhatIsNotTheApp() {
  for (const key of await caches.keys()) {
    if (!key.startsWith('shell-cache-')) continue;
    const cache = await caches.open(key);
    const start = await cache.match('/');
    if (start && (!isPageInsteadOfAsset(start) || /\/(uploads|api)\//.test(start.url))) await cache.delete('/');
  }
}

// Web Push (PWA Phase 1)
self.addEventListener('push', (event) => {
  let payload = {};
  try {
    if (event.data) payload = event.data.json();
  } catch {
    try {
      payload = { body: event.data ? event.data.text() : '' };
    } catch {
      payload = {};
    }
  }
  const title = (payload && payload.title) || 'Wabi';
  const body = (payload && payload.body) || 'New notification';
  const icon = (payload && payload.icon) || '/icon-192.png';
  const data = payload && typeof payload === 'object' ? { ...payload } : {};
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon,
      badge: icon,
      data,
      tag: typeof payload.tag === 'string' ? payload.tag : undefined
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = (event.notification && event.notification.data) || {};
  const params = new URLSearchParams();
  const kind = data.wabiNav || data.kind;
  if (kind) params.set('wabiNav', String(kind));
  if (data.channelId) params.set('channelId', String(data.channelId));
  if (data.messageId) params.set('messageId', String(data.messageId));
  if (data.callId) params.set('callId', String(data.callId));
  if (data.section) params.set('section', String(data.section));
  event.waitUntil(
    (async () => {
      const allClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of allClients) {
        if ('focus' in client) {
          await client.focus();
          try {
            client.postMessage({ type: 'wabi-navigate', payload: data });
          } catch (_) {}
          return;
        }
      }
      if (self.clients.openWindow) await self.clients.openWindow(params.toString() ? `/?${params.toString()}` : await communityAddress());
    })()
  );
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  if (data.type === 'wabi-skip-waiting') self.skipWaiting();
  // Only this version's own page: that another one runs says nothing about the copy here.
  if (data.type === 'wabi-started' && data.version === BUILD_ID) event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    const marker = data.opening ? OPENED_OPENING : OPENED;
    const otherMarker = data.opening ? OPENED : OPENED_OPENING;
    const clientId = event.source?.id;
    // At the root, the installed app and older tabs may open the community instead of the opening page.
    if (clientId && await (await cache.match(otherMarker))?.text() === clientId) return cache.delete(otherMarker);
    // A successful retry can recover a copy left marked by an earlier navigation to this page.
    return cache.delete(marker);
  })());
  if (data.type === 'wabi-which') event.waitUntil(tellWhatWasMissed(event.source, data.version).catch(() => {}));
  if (data.type === 'wabi-clear-media-cache') {
    event.waitUntil(forgetMedia(data.paths));
  }
});
