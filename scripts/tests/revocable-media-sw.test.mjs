import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const handlers = new Map();
let responseStatus = 200;
const requests = [];
const deletedCaches = [];
const worker = {
  location: { origin: 'https://wabi.test' },
  clients: { async claim() {}, async matchAll() { return []; } },
  addEventListener(name, handler) { handlers.set(name, handler); },
};
const source = readFileSync(new URL('../../frontend/static/sw.js', import.meta.url), 'utf8');
vm.runInNewContext(source, {
  self: worker,
  URL,
  Request,
  Response,
  Headers,
  fetch: async (request) => {
    requests.push(request);
    if (responseStatus === 0) throw new Error('offline');
    return new Response(responseStatus === 200 ? 'bytes' : 'revoked', {
      status: responseStatus,
    });
  },
  caches: {
    open() { throw new Error('no storage'); }, // Then every file comes from the server.
    async keys() { return ['media-cache-v3', 'media-cache-v4']; },
    async delete(name) { deletedCaches.push(name); return true; },
  },
});

let activation;
handlers.get('activate')({ waitUntil(promise) { activation = promise; } });
await activation;
assert.deepEqual(deletedCaches, ['media-cache-v3', 'media-cache-v4']);

let clearMessage;
handlers.get('message')({
  data: { type: 'wabi-clear-media-cache' },
  waitUntil(promise) { clearMessage = promise; },
});
await clearMessage;
assert.deepEqual(deletedCaches, [
  'media-cache-v3', 'media-cache-v4', 'media-cache-v3', 'media-cache-v4'
]);

async function fetchThroughWorker(path) {
  let responsePromise;
  handlers.get('fetch')({
    request: new Request(`https://wabi.test${path}`),
    respondWith(promise) { responsePromise = promise; },
  });
  assert.ok(responsePromise, `worker did not handle ${path}`);
  return responsePromise;
}

assert.equal((await fetchThroughWorker('/uploads/art.bin')).status, 200);
responseStatus = 410;
assert.equal((await fetchThroughWorker('/uploads/art.bin')).status, 410);
responseStatus = 0;
const offline = await fetchThroughWorker('/uploads/art.bin');
assert.equal(offline.status, 503);
assert.equal(offline.headers.get('cache-control'), 'no-store');
responseStatus = 200;
assert.equal((await fetchThroughWorker('/api/whiteboard/boards/b/files/f')).status, 200);
assert.equal(requests.length, 4);
assert.ok(requests.every((request) => request.cache === 'no-store'));

// A build file reaches the page although the browser has no room left to keep it.
{
  const own = new Map();
  let kept;
  vm.runInNewContext(source, {
    self: { ...worker, addEventListener(name, handler) { own.set(name, handler); } },
    URL, Request, Response, Headers,
    fetch: async () => Object.defineProperty(new Response('engine'), 'type', { value: 'basic' }),
    caches: {
      async match() { return undefined; },
      async open() { return { async match() { return undefined; }, async put() { throw new Error('QuotaExceededError'); } }; },
    },
  });
  let answer;
  own.get('fetch')({
    request: new Request('https://wabi.test/_app/immutable/workers/assets/reader.wasm'),
    respondWith(promise) { answer = promise; },
    waitUntil(promise) { kept = promise; },
  });
  assert.equal(await (await answer).text(), 'engine');
  await kept;
}

// Copies of uploaded files: shown only after the server allowed it for this very request.
{
  const own = new Map(), stores = new Map();
  const address = (key) => (typeof key === 'string' ? key : key.url);
  const caches = {
    async keys() { return [...stores.keys()]; },
    async delete(name) { return stores.delete(name); },
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map());
      const store = stores.get(name);
      return {
        async keys() { return [...store.keys()].map((url) => ({ url })); },
        async match(key) { return store.get(address(key))?.clone(); },
        async put(key, response) {
          const bytes = await response.arrayBuffer();
          store.delete(address(key));
          store.set(address(key), new Response(bytes, { headers: response.headers }));
        },
        async delete(key) { return store.delete(address(key)); },
      };
    },
  };
  // As app_router.rs answers: refusals first, then 304 for the same digest, then the bytes.
  const files = new Map();
  const seen = [];
  let refuse = 0, date = new Date(), answering = async () => {};
  const file = (name, size = 1000, more = {}) => files.set(`/uploads/${name}`, { bytes: new Uint8Array(size), etag: `"sha256-${name}-${size}"`, control: 'private, no-cache', ...more });
  vm.runInNewContext(source, {
    self: { ...worker, addEventListener(name, handler) { own.set(name, handler); } },
    URL, Request, Response, Headers, caches,
    fetch: async (request) => {
      assert.equal(request.cache, 'no-store');
      const { pathname } = new URL(request.url);
      const asked = request.headers.get('if-none-match');
      const sent = { path: pathname, asked, bytes: 0 };
      seen.push(sent);
      await answering();
      if (refuse === -1) throw new TypeError('no connection');
      if (refuse) return new Response('refused', { status: refuse });
      const { bytes, etag, control } = files.get(pathname);
      const headers = { 'content-length': String(bytes.length), 'cache-control': control, date: date.toUTCString(), ...(etag && { etag }) };
      if (etag && asked === etag) return new Response(null, { status: 304, headers });
      sent.bytes = bytes.length;
      return Object.defineProperty(new Response(bytes, { headers }), 'type', { value: 'basic' });
    },
  });
  const get = async (path, init) => {
    let answer;
    const waits = [];
    own.get('fetch')({
      request: new Request(`https://wabi.test${path}`, init),
      respondWith(promise) { answer = promise; }, waitUntil(promise) { waits.push(promise); },
    });
    const response = await answer;
    const size = (await response.arrayBuffer()).byteLength;
    await Promise.all(waits);
    return { status: response.status, size, sent: seen.at(-1) };
  };
  const tell = async (data) => {
    let work;
    own.get('message')({ data, waitUntil(promise) { work = promise; } });
    await work;
  };
  const kept = () => [...(stores.get('media-cache-v5')?.keys() ?? [])];

  // The second time the server is asked again and sends nothing, also under a renewed link.
  file('a.jpg');
  assert.deepEqual((await get('/uploads/a.jpg?lk=1&le=1&ls=first')).sent, { path: '/uploads/a.jpg', asked: null, bytes: 1000 });
  const again = await get('/uploads/a.jpg?lk=1&le=2&ls=second');
  assert.equal(again.status, 200);
  assert.equal(again.size, 1000);
  assert.equal(again.sent.bytes, 0);
  // The key in a link is not stored.
  assert.deepEqual(kept(), ['https://wabi.test/uploads/a.jpg']);

  // A changed file is sent again.
  file('a.jpg', 1200);
  assert.equal((await get('/uploads/a.jpg')).size, 1200);
  assert.equal((await get('/uploads/a.jpg')).sent.bytes, 0);

  // Without the server nothing is shown, and a busy server costs no copy.
  refuse = -1;
  assert.equal((await get('/uploads/a.jpg')).status, 503);
  refuse = 429;
  assert.equal((await get('/uploads/a.jpg')).status, 429);
  assert.equal(kept().length, 1);

  // A refusal is passed on and deletes the copy: signed out, run out, closed, removed.
  for (const status of [401, 403, 404, 410]) {
    refuse = 0;
    await get('/uploads/a.jpg');
    assert.equal(kept().length, 1);
    refuse = status;
    assert.equal((await get('/uploads/a.jpg')).status, status);
    assert.deepEqual(kept(), [], `a copy stayed after ${status}`);
  }
  refuse = 0;

  // Not kept: a part of a file, a file without a digest, a very large one, and what a caller wants fresh.
  file('old.jpg', 1000, { etag: null, control: 'private, no-store' });
  file('strict.jpg', 1000, { control: 'private, no-store' });
  file('film.mp4', 17 * 1024 * 1024);
  await get('/uploads/a.jpg', { headers: { range: 'bytes=0-9' } });
  await get('/uploads/a.jpg', { cache: 'no-store' });
  for (const name of ['old.jpg', 'strict.jpg', 'film.mp4']) await get(`/uploads/${name}`);
  assert.deepEqual(kept(), []);

  // A deleted message takes the copies of its files along, a sign-out all of them.
  for (const name of ['a.jpg', 'b.jpg', 'c.jpg']) { file(name); await get(`/uploads/${name}`); }
  await tell({ type: 'wabi-clear-media-cache', paths: ['/uploads/b.jpg'] });
  assert.deepEqual(kept(), ['https://wabi.test/uploads/a.jpg', 'https://wabi.test/uploads/c.jpg']);
  await tell({ type: 'wabi-clear-media-cache' });
  assert.deepEqual(kept(), []);
  // The small copy of a photo is kept beside it, under any link, and both go together.
  const both = ['https://wabi.test/uploads/a.jpg', 'https://wabi.test/uploads/a.jpg?size=small'];
  for (const gone of ['told', 'refused', 'refused as small']) {
    await get('/uploads/a.jpg?lk=0');
    await get('/uploads/a.jpg?lk=1&le=1&ls=first&size=small');
    assert.equal((await get('/uploads/a.jpg?lk=0&size=small')).sent.bytes, 0);
    assert.deepEqual(kept(), both);
    refuse = gone === 'told' ? 0 : 410;
    if (gone === 'told') await tell({ type: 'wabi-clear-media-cache', paths: ['/uploads/a.jpg'] });
    else await get(gone === 'refused' ? '/uploads/a.jpg?lk=0' : '/uploads/a.jpg?lk=0&size=small');
    refuse = 0;
    assert.deepEqual(kept(), [], gone);
  }
  // Also one that was still on its way.
  answering = async () => { answering = async () => {}; await tell({ type: 'wabi-clear-media-cache' }); };
  await get('/uploads/a.jpg');
  assert.deepEqual(kept(), []);

  // What nobody asks for leaves in time: over a week old, or over 128 MB.
  date = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  file('week.jpg');
  await get('/uploads/week.jpg');
  date = new Date();
  for (let index = 0; index < 11; index += 1) { file(`big${index}.jpg`, 15 * 1024 * 1024); await get(`/uploads/big${index}.jpg`); }
  assert.ok(!kept().some((url) => url.endsWith('week.jpg')));
  assert.ok(kept().length <= 9 && kept().at(-1).endsWith('big10.jpg'), `${kept().length} large files kept`);
}
