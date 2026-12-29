import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { digest, session } from './session.mjs';

const config = { consent: true, build: digest('game'), approved: ['gameplay', 'rendering'] };
const frame = tick => ({ tick, pickup: tick === 18, score: 0, warning: '', x: 4 + tick, pixels: 'A'.repeat(9216) });
const execute = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('./run.mjs', import.meta.url)), ...args], { encoding: 'utf8', timeout: 45000 });

test('consent and per-session authorization are required', () => {
  assert.notEqual(execute('--no-consent', 'unused').status, 0);
  assert.throws(() => session({ ...config, consent: false }));
  const stream = session({ ...config, approved: ['gameplay'] });
  assert.throws(() => stream.subscribe('rendering'));
  assert.throws(() => stream.read(session(config).subscribe('gameplay')));
  const key = stream.subscribe('gameplay');
  assert.throws(() => stream.subscribe('gameplay'));
  stream.revoke(key);
  assert.throws(() => stream.read(key));
  assert.throws(() => stream.resume(key));
});

test('reconnect returns only missed samples and end terminates access', () => {
  const stream = session(config);
  const key = stream.subscribe('rendering');
  stream.record(frame(0));
  stream.read(key);
  stream.disconnect(key);
  stream.record(frame(15));
  stream.record(frame(18));
  assert.throws(() => stream.read(key));
  stream.resume(key);
  assert.deepEqual(stream.read(key).map(r => r.tick), [15, 18]);
  assert.deepEqual(stream.read(key), []);
  assert.deepEqual(stream.end().status.observers, []);
  assert.throws(() => stream.subscribe('gameplay'));
  assert.throws(() => stream.read(key));
  assert.throws(() => stream.resume(key));
  assert.throws(() => stream.propose(key, {}));
  assert.throws(() => stream.record(frame(30)));
});

test('bounded frames strip incidental fields and isolate observers', () => {
  const stream = session(config);
  const a = stream.subscribe('gameplay'), b = stream.subscribe('rendering');
  assert.throws(() => stream.record({ ...frame(0), warning: 'arbitrary log' }));
  assert.throws(() => stream.record({ ...frame(0), pixels: 'A'.repeat(10000) }));
  stream.record({ ...frame(0), desktop: 'forbidden', build: 'wrong' });
  stream.read(a)[0].score = 10;
  const sample = stream.read(b)[0];
  assert.equal(sample.score, 0);
  assert.equal(sample.build, config.build);
  assert.ok(!Object.hasOwn(sample, 'desktop'));
  for (const tick of [15, 18, 30, 45]) stream.record(frame(tick));
  assert.throws(() => stream.record(frame(60)));
});

test('only delivered evidence can be cited and duplicates merge', () => {
  const stream = session(config);
  const a = stream.subscribe('gameplay'), b = stream.subscribe('rendering');
  for (const tick of [0, 15, 18]) stream.record(frame(tick));
  const finding = { evidence: stream.read(a).at(-1).evidence, issue: 'pickup' };
  assert.throws(() => stream.propose(b, finding));
  const foreign = session({ ...config, build: digest('other') });
  const outsider = foreign.subscribe('gameplay');
  for (const tick of [0, 15, 18]) foreign.record(frame(tick));
  foreign.read(outsider);
  assert.throws(() => foreign.propose(outsider, finding));
  stream.read(b);
  stream.propose(a, finding);
  stream.propose(a, finding);
  stream.propose(b, finding);
  const { drafts } = stream.end();
  assert.equal(drafts.length, 1);
  assert.deepEqual(drafts[0].reviewers, ['gameplay', 'rendering']);
});

test('real Redot entry point delivers the same bounded packet twice', { skip: !process.env.REDOT }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'relay-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const packets = [];
  for (const name of ['first', 'repeat']) {
    const folder = join(dir, name);
    const result = execute('--consent-fixture', folder);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(await readFile(join(folder, 'review.json')));
    packets.push(report);
    assert.equal((await readdir(folder)).length, 6);
    assert.deepEqual(report.frames.map(row => row.ms), [0, 250, 300, 500, 750]);
    assert.deepEqual(report.receipts.gameplay, report.receipts.rendering);
    assert.ok(report.history.some(s => s.observers.some(o => !o.online && o.cursor === 2 && s.samples === 5)));
    assert.equal(report.status.ended, true);
    assert.deepEqual(report.drafts.map(d => [d.ms, d.reviewers.length]), [[300, 2], [500, 1]]);
    for (const row of report.frames) {
      const image = await readFile(join(folder, row.file));
      assert.equal(digest(image), row.sha256);
      const offset = image.length - 64 * 36 * 3 + (24 * 64 + row.x + 2) * 3;
      assert.equal(image.readUIntBE(offset, 3) === 0x00ffff, row.tick !== 30);
      assert.equal(row.scene, report.scene);
      assert.equal(row.build, report.build);
    }
  }
  assert.deepEqual(packets[0], packets[1]);
});
