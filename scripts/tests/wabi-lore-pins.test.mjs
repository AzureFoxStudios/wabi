import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const path = 'core/crates/wabi-server/src/api/standby.rs';
const revision = 'bb84996e0eee531e1258d41c049db38a582c4b2b';
const channelId = 'ch_460';
const args = { channelId, revision, path, start: 2, end: 4 };
const source = await readFile(new URL('../../' + path, import.meta.url), 'utf8');
const rooms = '/api/bot/rooms';
const current = '/api/addons/lore/repos/1120/files/' + path;
const pinned = current + '?revision=' + revision;

test('opt-in Lore reader over MCP stdio', { timeout: 20000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wabi-pins-'));
  const file = join(dir, 'policy.json');
  let allowed = true, status = 200, snapshot = source, live = source;
  const calls = [];
  const server = createServer((req, res) => {
    calls.push(req.url);
    if (req.method !== 'GET' || req.headers.authorization !== 'Bot fixture-only') return res.writeHead(403).end();
    if (req.url === rooms) return res.end(JSON.stringify({ rooms: allowed ? [{ id: channelId, kind: 'lore' }] : [] }));
    if (req.url === pinned) return res.writeHead(status).end(snapshot);
    if (req.url === current) return res.end(live);
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const config = { version: 1, channelId, botToken: 'fixture-only', serverUrl: 'http://127.0.0.1:' + server.address().port };
  async function approve(bytes) {
    const pins = bytes === null ? [] : [{ ...args, sha256: createHash('sha256').update(bytes).digest('hex') }];
    await writeFile(file, JSON.stringify({ ...config, pins }), { mode: 0o600 });
  }
  await approve(source);
  const child = spawn(process.execPath, ['scripts/wabi-lore-pins.mjs', '--connection', file], { cwd: new URL('../../', import.meta.url) });
  t.after(async () => {
    child.kill();
    server.closeAllConnections();
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const reply = JSON.parse((await lines.next()).value);
    assert.equal(reply.id, id);
    assert.ok(!JSON.stringify(reply).includes('fixture-only'));
    return reply.result;
  }
  const call = (override = {}) => rpc('tools/call', { name: 'read_lore_pin', arguments: { ...args, ...override } });
  const denied = async override => assert.equal((await call(override)).isError, true);
  await rpc('initialize');
  await t.test('only the read tool is exposed', async () => {
    assert.deepEqual((await rpc('tools/list')).tools.map(x => x.name), ['read_lore_pin']);
  });
  await t.test('cold and repeat return approved standby lines and detect drift', async () => {
    for (const stale of [false, true]) {
      live = stale ? 'different' : source;
      const result = JSON.parse((await call()).content[0].text);
      assert.equal(result.text, source.split(/\r?\n/).slice(1, 4).join('\n'));
      assert.equal(result.stale, stale);
      assert.equal(result.revision, revision);
      assert.deepEqual(calls.splice(0), [rooms, pinned, current]);
    }
  });
  await t.test('scope, traversal, unsupported arguments and oversized ranges fail locally', async () => {
    for (const change of [{ channelId: 'ch_1' }, { path: '../file' }, { revision: 'HEAD' },
      { revision: '0'.repeat(40) }, { start: 1 }, { end: 82 }, { end: 1 }, { extra: true }]) await denied(change);
    assert.deepEqual(calls, []);
  });
  await t.test('revoked room is checked on every read', async () => {
    allowed = false;
    await denied();
    assert.deepEqual(calls.splice(0), [rooms]);
    allowed = true;
  });
  await t.test('no fallback on refused, missing or mismatched pin', async () => {
    snapshot = 'wrong';
    for (status of [403, 404, 200]) {
      await denied();
      assert.deepEqual(calls.splice(0), [rooms, pinned]);
    }
  });
  await t.test('no binary or excessive source, no overlong output', async () => {
    for (snapshot of ['a\nb\nc\n\0', 'a\n' + 'a'.repeat(8193) + '\nc\nd', 'x'.repeat(1048577)]) {
      await approve(snapshot);
      await denied();
      assert.deepEqual(calls.splice(0), [rooms, pinned]);
    }
  });
  await t.test('operator can revoke a pin without restarting the process', async () => {
    await approve(null);
    await denied();
    assert.deepEqual(calls, []);
  });
});
