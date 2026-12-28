// Pictures marked as spoilers must stay marked through restarts and a replay of
// the log, and what a build from before the mark does with them must be known.
// Two real servers, made-up accounts, one throwaway data directory.
//
// Usage: node scripts/authority-album-spoiler-restart-smoke.mjs --first-binary OLD --binary NEW [--cli NEW-wabidb-cli]
// OLD is a build that records who added an item but knows no spoilers (`main`
// of 28 December 2026). The step before that: authority-album-adder-restart-smoke.mjs.
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import net from 'node:net';

const argument = name => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };
assert.ok(argument('--binary') && argument('--first-binary'), 'needs --first-binary OLD --binary NEW');
const [older, newer] = [resolve(argument('--first-binary')), resolve(argument('--binary'))];
const root = await mkdtemp('/tmp/wabi-album-spoiler-');
const running = new Set();

/** The server, or the reason it did not start. */
async function open(program, home) {
	const listener = net.createServer();
	await new Promise(done => listener.listen(0, '127.0.0.1', done));
	const { port } = listener.address();
	await new Promise(done => listener.close(done));
	await mkdir(home, { recursive: true });
	const child = spawn(program, ['--data-dir', `${home}/data`, '--host', '127.0.0.1', '--port', String(port)], {
		cwd: home, env: { PATH: process.env.PATH, WABI_UPLOADS_DIR: `${home}/uploads`, WABI_LOG_DIR: `${home}/logs` }, stdio: ['ignore', 'pipe', 'pipe']
	});
	running.add(child);
	let output = '';
	for (const stream of [child.stdout, child.stderr]) stream.on('data', text => { output += text; });
	const exited = new Promise(done => child.once('exit', done)).then(() => running.delete(child));
	const origin = `http://127.0.0.1:${port}`;
	for (let attempt = 0; attempt < 600; attempt++) {
		if (child.exitCode !== null) return { refusal: output.split('\n').filter(line => /error|corrupt|unknown record/i.test(line)).join('\n') };
		try { if ((await fetch(`${origin}/readyz`)).ok) return { child, origin, exited }; } catch { /* Starting. */ }
		await new Promise(done => setTimeout(done, 50));
	}
	throw new Error('Server did not become ready');
}
async function start(program, home) {
	const server = await open(program, home);
	assert.ok(server.origin, `did not start: ${server.refusal}`);
	return server;
}
async function stop(server, signal = 'SIGTERM') {
	server.child.kill(signal);
	await server.exited;
	if (signal === 'SIGTERM') assert.equal(server.child.exitCode, 0, 'clean shutdown');
}
async function ok(server, path, method = 'GET', body) {
	const response = await fetch(server.origin + path, {
		method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body)
	});
	const text = await response.text();
	assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
	return text ? JSON.parse(text) : null;
}
let token, album;
const items = async server => (await ok(server, `/api/albums/${album}/items`)).items;
const add = async (server, name, spoiler) => (await ok(server, `/api/albums/${album}/items`, 'POST', {
	attachmentUrl: `https://media.example.com/${name}`, attachmentName: name, attachmentMime: 'image/png', ...(spoiler ? { spoiler } : {})
})).item;
const mark = (server, item, spoiler) => ok(server, `/api/albums/${album}/items/${item.id}/spoiler`, 'PUT', { spoiler });
const marks = listed => listed.map(item => `${item.attachment_name}${item.spoiler ? ' (spoiler)' : ''}`).sort().join(', ');
const copy = async (from, name) => { await cp(from, `${root}/${name}`, { recursive: true }); return `${root}/${name}`; };
const forget = (home, ...files) => Promise.all(files.map(file => rm(`${home}/data/wabidb/projections/${file}`)));

try {
	const home = `${root}/one`;
	let server = await start(older, home);
	token = (await ok(server, '/api/auth/register', 'POST', { username: 'owner_fixture', password: 'Disposable-Spoiler-2026!' })).accessToken;
	const made = await ok(server, '/api/channels', 'POST', { name: 'pictures', channel_type: 'gallery' });
	album = (await ok(server, '/api/albums', 'POST', { scopeType: 'channel', scopeId: made.id ?? made.channel.id, name: 'album' })).album.id;
	const [first, second] = [await add(server, 'old-1.png'), await add(server, 'old-2.png')];
	const before = await items(server);
	await stop(server);

	server = await start(newer, home);
	assert.deepEqual(await items(server), before.map(item => ({ ...item, spoiler: false })), 'nothing that was there is a spoiler');
	await mark(server, first, true);
	await mark(server, second, true);
	await mark(server, second, false);
	await add(server, 'new-1.png', true);
	await add(server, 'new-2.png');
	const after = await items(server);
	const want = 'new-1.png (spoiler), new-2.png, old-1.png (spoiler), old-2.png';
	assert.equal(marks(after), want);
	await stop(server);
	const readModel = (await readdir(`${home}/data/wabidb/projections`)).filter(name => name.startsWith('read-model'));
	for (const [how, files] of [['the saved files', []], ['the log without the snapshot', ['snapshot.json']], ['the log alone', ['snapshot.json', ...readModel]]]) {
		await forget(home, ...files);
		server = await start(newer, home);
		assert.deepEqual(await items(server), after, `restarted from ${how}`);
		await stop(server);
	}
	console.log(`The newer build lists the same from the saved files, from the log without the snapshot and from the log alone: ${want}`);
	if (argument('--cli')) {
		for (const command of ['check', 'verify']) {
			const { status, stdout, stderr } = spawnSync(resolve(argument('--cli')), [command, `${home}/data/wabidb`], { encoding: 'utf8' });
			assert.equal(status, 0, stdout + stderr);
		}
		console.log('wabidb-cli check and verify pass.');
	}

	// Going back: after a clean stop, after a crash right after a mark, and with marks taken off again.
	const crashed = await copy(home, 'crashed');
	server = await start(newer, crashed);
	await mark(server, second, true);
	await stop(server, 'SIGKILL');
	const unmarked = await copy(home, 'unmarked');
	server = await start(newer, unmarked);
	for (const item of (await items(server)).filter(item => item.spoiler)) await mark(server, item, false);
	await stop(server);
	for (const [how, place] of [['after a clean stop', await copy(home, 'stopped')], ['after a crash', crashed], ['with every mark taken off and a clean stop', unmarked]]) {
		server = await open(older, place);
		if (!server.origin) {
			console.log(`Older build ${how}: refuses to start.\n  ${server.refusal.slice(0, 500)}`);
		} else {
			const listed = await items(server);
			console.log(`Older build ${how}: starts and lists ${marks(listed)}`);
			// It must never show a covered picture bare.
			for (const item of listed) assert.ok(place === unmarked || !after.find(other => other.id === item.id)?.spoiler, `${item.attachment_name} is shown without its cover`);
			await stop(server);
		}
		server = await start(newer, place);
		const back = marks(await items(server));
		assert.equal(back, place === unmarked ? want.replaceAll(' (spoiler)', '') : place === crashed ? `${want} (spoiler)` : want, 'forward again: everything is back');
		await stop(server);
		console.log('  forward again: every picture and every mark is back.');
	}
	await rm(root, { recursive: true, force: true });
	console.log('PASS');
} finally {
	for (const child of running) child.kill('SIGKILL');
}
