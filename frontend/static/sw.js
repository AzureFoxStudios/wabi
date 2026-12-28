// Wabi Custom Service Worker — no third-party dependencies
// Replaces vite-plugin-pwa / workbox
//
// Finding 12: install actually precaches a shell; navigate falls back to it;
//             revocable files always ask the server first.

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
  '/',
  '/offline.html',
  '/manifest.webmanifest',
  '/favicon.png',
  '/wabi-logo-boot.webp',
];

// ---------------------------------------------------------------------------
// Install — pre-cache the app shell (finding 12)
// ---------------------------------------------------------------------------
self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      if (BUILD_ID === 'unversioned' || APP_PRECACHE_URLS.length === 0) {
        throw new Error('Static build did not provide an offline asset list');
      }
      const shell = await caches.open(SHELL_CACHE);
      const app = await caches.open(APP_ASSET_CACHE);
      const putRequired = async (cache, path) => {
        if (await cache.match(path, ANY_COPY)) return;
        const ask = (mode) => fetch(new Request(path, { cache: mode, credentials: 'same-origin' }));
        // A build file never changes under its name, so what the page has just loaded is not loaded
        // again. A page stored there by an older server (see below) is.
        let response = await ask(cache === app ? 'default' : 'reload');
        if (cache === app && isPageInsteadOfAsset(response)) response = await ask('reload');
        if (cache === app && isPageInsteadOfAsset(response)) throw new Error(`Cannot precache ${path}: a page came instead`);
        if (!response.ok || response.type !== 'basic') throw new Error(`Cannot precache ${path}: ${response.status}`);
        await cache.put(path, response);
      };
      // A failed chunk leaves the previous worker and its complete caches
      // active. A few at a time: a browser has six connections to an
      // HTTP/1.1 server, and somebody may be signing in meanwhile.
      for (const paths of [SHELL_PRECACHE_URLS, APP_PRECACHE_URLS]) {
        for (let index = 0; index < paths.length; index += 4) {
          await Promise.all(paths.slice(index, index + 4).map(path =>
            putRequired(paths === SHELL_PRECACHE_URLS ? shell : app, path)
          ));
        }
      }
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
      self.clients.claim(),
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

  // Navigation / HTML — network first, fallback to cached shell or offline page
  if (request.mode === 'navigate') {
    event.respondWith(navigationHandler(request, event));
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

async function navigationHandler(request, event) {
  try {
    const response = await fetch(request);
    // The server has had too many requests for a moment. The copy opens Wabi; the answer itself
    // would be a line of code on a white page.
    if (response.status === 429) throw new Error('busy');
    // Keep a fresh copy of the app's own page as the shell. An address that ends in a file name
    // is another page or no page at all.
    const isApp = isPageInsteadOfAsset(response) && !new URL(request.url).pathname.split('/').pop().includes('.');
    if (response && response.ok && response.type === 'basic' && isApp) {
      const cache = await caches.open(SHELL_CACHE);
      const putPromise = cache.put('/', response.clone()).catch(() => {});
      if (event && typeof event.waitUntil === 'function') {
        event.waitUntil(putPromise);
      }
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
  if (kept && response.status === 304) return kept;
  if (cache && mayKeep(response)) {
    event.waitUntil(keepMedia(cache, key, response.clone(), cleared).catch(() => {}));
  } else if (cache && [401, 403, 404, 410].includes(response.status)) {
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
  const previousShell = keys.filter(key => key.startsWith('shell-cache-') && key !== SHELL_CACHE).at(-1);
  const previousAssets = keys.filter(key => key.startsWith('app-assets-') && key !== APP_ASSET_CACHE).at(-1);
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
  const targetUrl = params.toString() ? `/?${params.toString()}` : '/';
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
      if (self.clients.openWindow) await self.clients.openWindow(targetUrl);
    })()
  );
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  if (data.type === 'wabi-skip-waiting') self.skipWaiting();
  if (data.type === 'wabi-clear-media-cache') {
    event.waitUntil(forgetMedia(data.paths));
  }
});
