import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { Worker } from 'node:worker_threads';
import { digest, session } from './session.mjs';

const [flag, destination] = process.argv.slice(2);
const engine = process.env.REDOT;
if (flag !== '--consent-fixture' || !destination || !isAbsolute(engine ?? '') || process.argv.length !== 4)
  throw new Error('Set REDOT to an absolute editor path and pass --consent-fixture NEW_DIRECTORY');

async function review(role, samples) {
  const worker = new Worker(new URL('./reviewer.mjs', import.meta.url), { workerData: { role, samples } });
  try { return (await once(worker, 'message'))[0]; }
  finally { await worker.terminate(); }
}

const work = await mkdtemp(join(tmpdir(), 'wabi-relay-'));
try {
  const env = { HOME: work, XDG_CONFIG_HOME: work, XDG_CACHE_HOME: work, XDG_DATA_HOME: work };
  const run = args => execFileSync(engine, args, { cwd: work, env, encoding: 'utf8', timeout: 30000, maxBuffer: 65536 });
  const version = run(['--version']).trim();
  if (version !== '26.3.stable.official.85e520394') throw new Error('Unexpected editor build');
  const source = {};
  for (const name of ['project.godot', 'Relay.tscn', 'relay.gd']) {
    const bytes = await readFile(new URL('./game/' + name, import.meta.url));
    source[name] = digest(bytes);
    await writeFile(join(work, name), bytes);
  }
  const build = digest(JSON.stringify({ version, source }));
  const stream = session({ consent: true, build, approved: ['gameplay', 'rendering'] });
  const a = stream.subscribe('gameplay'), b = stream.subscribe('rendering');
  const history = [stream.status()];
  const gameplay = [], rendering = [];
  const output = run(['--headless', '--path', work, '--fixed-fps', '60', '--quit-after', '100']);
  for (const line of output.split('\n').filter(line => line.startsWith('RELAY '))) {
    const row = JSON.parse(line.slice(6));
    stream.record(row);
    gameplay.push(...stream.read(a));
    if (row.tick <= 15) rendering.push(...stream.read(b));
    if (row.tick === 15) stream.disconnect(b);
    history.push(stream.status());
  }
  stream.resume(b);
  rendering.push(...stream.read(b));
  history.push(stream.status());
  const [first, second] = await Promise.all([review('gameplay', gameplay), review('rendering', rendering)]);
  if (first.seen.length !== 5 || JSON.stringify(first.seen) !== JSON.stringify(second.seen))
    throw new Error('Missing or divergent evidence');
  for (const finding of first.findings) stream.propose(a, finding);
  for (const finding of second.findings) stream.propose(b, finding);
  const { frames, ...report } = stream.end();
  history.push(report.status);
  if (report.drafts.length !== 2 || !report.drafts.some(d => d.tick === 18 && d.reviewers.length === 2) ||
      !report.drafts.some(d => d.tick === 30 && d.reviewers.includes('rendering'))) throw new Error('Unexpected findings');
  await mkdir(destination, { mode: 0o700 });
  for (const frame of frames) {
    const file = 'tick-' + frame.tick + '.ppm';
    const image = Buffer.concat([Buffer.from('P6\n64 36\n255\n'), Buffer.from(frame.pixels, 'base64')]);
    await writeFile(join(destination, file), image, { mode: 0o600 });
    delete frame.pixels;
    Object.assign(frame, { file, sha256: digest(image) });
  }
  const packet = { synthetic: true, version, source, ...report, history, frames, receipts: { gameplay: first.seen, rendering: second.seen } };
  await writeFile(join(destination, 'review.json'), JSON.stringify(packet, null, 2) + '\n', { mode: 0o600 });
  console.log('SYNTHETIC_REVIEW_OK', build, report.status, report.drafts.map(d => [d.title, d.reviewers]));
} finally {
  await rm(work, { recursive: true, force: true });
}
