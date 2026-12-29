import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';

const skillPath = name => '.agents/skills/wabi/' + name + '/SKILL.md';
const db = 'wabi-wabidb-replay', game = 'wabi-redot-playtest';
const channelId = 'ch_460';
const source = 'core/crates/wabidb/src/';
const script = 'scripts/wabi-project-skills.mjs';

test('approved project skills over CLI and MCP', { timeout: 30000 }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'skills-'));
  const config = join(cwd, 'connection.json');
  let member = true, requests = 0;
  const server = createServer((req, res) => {
    requests++;
    if (req.method !== 'GET' || req.url !== '/api/bot/rooms' || req.headers.authorization !== 'Bot fixture-only') return res.writeHead(403).end();
    res.end(JSON.stringify({ rooms: member ? [{ id: channelId, kind: 'lore' }] : [] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await rm(cwd, { recursive: true, force: true });
  });
  const copy = async path => {
    await mkdir(dirname(join(cwd, path)), { recursive: true });
    await copyFile(new URL('../../' + path, import.meta.url), join(cwd, path));
  };
  const files = ['sequencer/run_command.rs', 'engine/replay.rs', 'tests/pre_versioning_fixture.rs'].map(x => source + x);
  for (const path of [script, 'scripts/wabi-project-mcp.mjs', skillPath(db), skillPath(game), ...files]) await copy(path);
  const policy = { version: 1, serverUrl: 'http://127.0.0.1:' + server.address().port, botToken: 'fixture-only', channelId, skills: {} };
  for (const key of [db, game]) policy.skills[key] = createHash('sha256').update(await readFile(join(cwd, skillPath(key)))).digest('hex');
  const save = () => writeFile(config, JSON.stringify(policy), { mode: 0o600 });
  await save();
  const base = [script, '--connection', config];
  const cli = async (...args) => JSON.parse((await promisify(execFile)(process.execPath, [...base, ...args], { cwd })).stdout);
  const child = spawn(process.execPath, [...base, 'stdio'], { cwd });
  t.after(() => child.kill());
  const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let seq = 0;
  async function send(method, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }) + '\n');
    const { value } = await output.next();
    assert.ok(!value.includes('fixture-only'));
    return JSON.parse(value).result;
  }
  await send('initialize');
  const invoke = (name, args) => send('tools/call', { name, arguments: { channelId, ...args } });
  const read = (name, more = {}) => invoke('read_project_skill', { name, revision: policy.skills[name], ...more });
  const decode = result => JSON.parse(result.content[0].text);
  await t.test('compact discovery agrees across independent processes', async () => {
    const start = performance.now();
    const listing = decode(await invoke('list_project_skills'));
    t.diagnostic('MCP listing ' + Buffer.byteLength(JSON.stringify(listing)) + ' bytes, ' + Math.round(performance.now() - start) + ' ms');
    assert.deepEqual(listing, await cli('list', channelId));
    assert.deepEqual(listing.items.map(x => x.name), [db, game]);
    assert.ok(Buffer.byteLength(JSON.stringify(listing)) < 1200);
    assert.ok(listing.items.every(x => !x.markdown && !x.references));
  });
  await t.test('both processes retrieve identical selected revisions and report absent candidates', async () => {
    for (const key of [db, game]) {
      const answer = decode(await read(key));
      assert.deepEqual(answer, await cli('read', channelId, key, policy.skills[key]));
      assert.equal(answer.markdown, await readFile(join(cwd, skillPath(key)), 'utf8'));
      assert.equal(answer.references.length, 3);
      assert.ok(answer.references.every(r => r.status === (key === db ? 'matches' : 'unavailable')));
    }
  });
  await t.test('a changed source range is stale', async () => {
    await writeFile(join(cwd, files[0]), 'changed');
    assert.deepEqual(decode(await read(db)).references.map(r => r.status), ['stale', 'matches', 'matches']);
  });
  await t.test('wrong room, traversal, revision and unapproved parameters fail closed', async () => {
    for (const arg of [{ channelId: 'ch_1' }, { name: '../secret' }, { revision: '0'.repeat(64) }, { path: 'other' }])
      assert.equal((await read(db, arg)).isError, true);
  });
  await t.test('room revocation takes effect between calls', async () => {
    member = false;
    const count = requests;
    assert.equal((await read(db)).isError, true);
    assert.equal((await invoke('list_project_skills')).isError, true);
    assert.equal(requests, count + 2);
    member = true;
  });
  await t.test('local revision and approval changes require fresh review', async () => {
    await writeFile(join(cwd, skillPath(game)), 'unreviewed');
    assert.equal((await read(game)).isError, true);
    const revision = policy.skills[db];
    policy.skills = {};
    await save();
    assert.equal((await read(db, { revision })).isError, true);
    assert.deepEqual(decode(await invoke('list_project_skills')).items, []);
  });
});
