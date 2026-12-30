// A server that has had too many requests for a moment answers 429 to the page too. The app then
// opens from the copy on the device; without a copy the offline page says to try again.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../../frontend/static/sw.js', import.meta.url), 'utf8');

async function open(status, copies) {
  const handlers = new Map(), stored = [];
  vm.runInNewContext(source, {
    self: { location: { origin: 'https://wabi.test' }, addEventListener: (name, handler) => handlers.set(name, handler) },
    URL, Request, Response, Headers, setTimeout: (run, ms) => setTimeout(run, ms).unref(),
    fetch: async () => new Response(status === 200 ? 'fresh page' : '{"error":"Rate limit exceeded."}', {
      status, headers: { 'Content-Type': status === 200 ? 'text/html' : 'application/json' },
    }),
    caches: { open: async () => ({
      match: async (key) => (copies[key] ? new Response(copies[key]) : undefined),
      put: async (key) => { stored.push(key); },
    }) },
  });
  let answer;
  handlers.get('fetch')({
    request: { method: 'GET', mode: 'navigate', url: 'https://wabi.test/' },
    respondWith: (promise) => { answer = promise; }, waitUntil() {},
  });
  return { page: await (await answer).text(), stored };
}

test('a busy server opens the copy of the app, and nothing of its answer is kept', async () => {
  const copies = { '/': 'copy of the app', '/offline.html': 'offline page' };
  assert.deepEqual(await open(429, copies), { page: 'copy of the app', stored: [] });
  assert.deepEqual(await open(429, { '/offline.html': 'offline page' }), { page: 'offline page', stored: [] });
  assert.match((await open(429, {})).page, /Try again/);
  // Any other answer is shown as it came. (A page of the app is also kept: `type` is not `basic` here.)
  assert.equal((await open(200, copies)).page, 'fresh page');
  assert.match((await open(404, copies)).page, /Rate limit/);
});
