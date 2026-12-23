// What an album lists must survive an upgrade, restarts and a replay of the
// log, and what an older build does with newer items must be known.
// Two real servers, made-up accounts, one throwaway data directory.
//
// Usage: node scripts/authority-album-adder-restart-smoke.mjs --first-binary OLD --binary NEW [--cli NEW-wabidb-cli]
// OLD writes albums and items, NEW opens them, adds and removes, and restarts
// from the saved files, from the log without the snapshot, and from the log
// alone. Then OLD opens copies of the result; what it does is printed.
// A removed item is counted in nothing the server lists, so only the engine
// tests look at removed records; no server writes album_item_updated.
import assert from 'node:assert/strict';
import { cp, mkdtemp, mkdir, readdir, rm } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import net from 'node:net';

const argument = name => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };
assert.ok(argument('--binary') && argument('--first-binary'), 'needs --first-binary OLD --binary NEW');
const [older, newer] = [resolve(argument('--first-binary')), resolve(argument('--binary'))];
const root = await mkdtemp('/tmp/wabi-album-adder-');
const pause = ms => new Promise(done => setTimeout(done, ms));
const running = new Set();
let starts = 0;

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
	const log = createWriteStream(`${root}/process-${++starts}.log`);
	for (const stream of [child.stdout, child.stderr]) stream.on('data', text => { output += text; log.write(text); });
	const exited = new Promise(done => child.once('exit', done)).then(() => running.delete(child));
	const origin = `http://127.0.0.1:${port}`;
	for (let attempt = 0; attempt < 600; attempt++) {
		if (child.exitCode !== null) return { refusal: output.split('\n').filter(line => /error|corrupt|unknown record/i.test(line)).join('\n') };
		try { if ((await fetch(`${origin}/readyz`)).ok) return { child, origin, exited, output: () => output }; } catch { /* Starting. */ }
		await pause(50);
	}
	throw new Error(`Server did not become ready; inspect ${root}`);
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
async function call(server, path, method = 'GET', body, token) {
	const response = await fetch(server.origin + path, {
		method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
		body: body ? JSON.stringify(body) : undefined
	});
	const text = await response.text();
	return { status: response.status, body: text ? JSON.parse(text) : null };
}
async function ok(...request) {
	const { status, body } = await call(...request);
	assert.ok(status < 300, `${request[2] ?? 'GET'} ${request[1]}: ${status} ${JSON.stringify(body)}`);
	return body;
}
const person = async (server, username) => {
	const answer = await ok(server, '/api/auth/register', 'POST', { username, password: 'Disposable-Album-2026!' });
	return { token: answer.accessToken, id: JSON.parse(Buffer.from(answer.accessToken.split('.')[1], 'base64url')).sub };
};
const add = async (server, album, who, name) => (await ok(server, `/api/albums/${album}/items`, 'POST', {
	attachmentUrl: `https://media.example.com/${name}`, attachmentName: name, attachmentSize: name.length, attachmentMime: 'image/png', caption: `caption of ${name}`
}, who.token)).item;
const remove = (server, album, who, item) => call(server, `/api/albums/${album}/items/${item}`, 'DELETE', undefined, who.token);
/** Every album with every item, in a fixed order. */
async function everything(server, room, who) {
	const { albums } = await ok(server, `/api/albums?scopeType=channel&scopeId=${room}`, 'GET', undefined, who.token);
	const listed = {};
	for (const { id, name, item_count } of albums.sort((a, b) => a.id.localeCompare(b.id))) {
		const { items } = await ok(server, `/api/albums/${id}/items`, 'GET', undefined, who.token);
		listed[id] = { name, item_count, items: items.sort((a, b) => a.id.localeCompare(b.id)) };
	}
	return listed;
}
const names = listed => Object.values(listed).map(({ name, items }) => `${name}: ${items.map(item => item.attachment_name).sort().join(', ')}`);
const withoutAdder = listed => JSON.parse(JSON.stringify(listed, (key, value) => key === 'added_by' ? undefined : value));
const copy = async name => { const home = `${root}/${name}`; await cp(`${root}/one`, home, { recursive: true }); return home; };
const forget = (home, ...files) => Promise.all(files.map(file => rm(`${home}/data/wabidb/projections/${file}`)));
const readModel = async home => (await readdir(`${home}/data/wabidb/projections`)).filter(name => name.startsWith('read-model'));

try {
	const home = `${root}/one`;
	let server = await start(older, home);
	const [owner, member, other] = [await person(server, 'owner_fixture'), await person(server, 'member_fixture'), await person(server, 'other_fixture')];
	const created = await ok(server, '/api/channels', 'POST', { name: 'pictures', channel_type: 'gallery' }, owner.token);
	const room = created.id ?? created.channel.id;
	for (const who of [member, other]) await ok(server, `/api/channels/${room}/join`, 'POST', undefined, who.token);
	const album = async name => (await ok(server, '/api/albums', 'POST', { scopeType: 'channel', scopeId: room, name }, owner.token)).album.id;
	const [first, second, dropped] = [await album('first'), await album('second'), await album('dropped')];
	const old = [];
	for (const [where, who, name] of [[first, owner, 'old-1.png'], [first, member, 'old-2.png'], [first, member, 'old-3.png'], [second, other, 'old-4.png'], [dropped, member, 'old-5.png']]) {
		old.push(await add(server, where, who, name));
	}
	assert.equal((await remove(server, first, owner, old[2].id)).status, 204);
	await ok(server, `/api/albums/${dropped}`, 'DELETE', undefined, owner.token);
	const before = await everything(server, room, member);
	assert.deepEqual(names(before), ['first: old-1.png, old-2.png', 'second: old-4.png']);
	await stop(server);
	const arranged = await copy('arranged');

	server = await start(newer, home);
	assert.deepEqual(await everything(server, room, member), before, 'the newer build lists what the older one listed, item by item');
	assert.equal((await remove(server, first, member, old[1].id)).status, 403, 'an older item names nobody');
	const mine = await add(server, first, member, 'new-1.png');
	assert.equal(String(mine.added_by), String(member.id));
	const gone = await add(server, first, member, 'new-2.png');
	await add(server, second, other, 'new-3.png');
	assert.equal((await remove(server, first, other, gone.id)).status, 403, 'somebody else may not');
	assert.equal((await remove(server, first, member, gone.id)).status, 204, 'who added it may');
	assert.equal((await remove(server, first, owner, old[0].id)).status, 204, 'an older item is removed as before');
	const after = await everything(server, room, member);
	assert.deepEqual(names(after), ['first: new-1.png, old-2.png', 'second: new-3.png, old-4.png']);
	await stop(server);

	for (const [how, files] of [['the saved files', []], ['the log without the snapshot', ['snapshot.json']], ['the log alone', ['snapshot.json', ...await readModel(home)]]]) {
		await forget(home, ...files);
		server = await start(newer, home);
		assert.deepEqual(await everything(server, room, member), after, `restarted from ${how}`);
		await stop(server);
		console.log(`The newer build lists the same ${Object.values(after).flatMap(({ items }) => items).length} items from ${how}.`);
	}
	if (argument('--cli')) {
		for (const command of ['check', 'verify']) {
			const { status, stdout, stderr } = spawnSync(resolve(argument('--cli')), [command, `${home}/data/wabidb`], { encoding: 'utf8' });
			assert.equal(status, 0, stdout + stderr);
		}
		console.log('wabidb-cli check and verify pass.');
	}
	// A crash: the new item is only in the log.
	const crashed = await copy('crashed');
	server = await start(newer, crashed);
	const late = await add(server, first, member, 'late.png');
	const withLate = await everything(server, room, member);
	await stop(server, 'SIGKILL');
	const crashedForOlder = `${root}/crashed-older`;
	await cp(crashed, crashedForOlder, { recursive: true });
	server = await start(newer, crashed);
	assert.deepEqual(await everything(server, room, member), withLate, 'nothing is lost in a crash');
	assert.equal((await remove(server, first, member, late.id)).status, 204);
	await stop(server);

	// Going back.
	const replayed = await copy('back-replayed');
	await forget(replayed, 'snapshot.json');
	const stopped = await copy('back-stopped');
	for (const [how, place] of [['after a clean stop', stopped], ['after a crash', crashedForOlder], ['without the snapshot', replayed]]) {
		server = await open(older, place);
		if (!server.origin) {
			console.log(`Older build ${how}: refuses to start.\n  ${server.refusal.slice(0, 600)}`);
			server = await start(newer, place);
			const kept = await everything(server, room, member);
			assert.deepEqual(kept, place === crashedForOlder ? withLate : after, 'the refused start harmed nothing');
			await stop(server);
			continue;
		}
		const listed = await everything(server, room, member);
		const missing = Object.entries(after).flatMap(([id, { items }]) => items.filter(item => !listed[id]?.items.some(found => found.id === item.id)));
		console.log(`Older build ${how}: starts. It lists ${names(listed).join(' | ')}; missing: ${missing.map(item => item.attachment_name).join(', ') || 'nothing'}`);
		assert.ok(missing.every(item => item.added_by !== undefined), 'an item both builds know went missing');
		const since = await add(server, first, member, 'since.png');
		assert.equal((await remove(server, first, owner, mine.id)).status === 204, !missing.some(item => item.id === mine.id), 'only a listed item can be removed');
		await stop(server);
		const second_ = await open(older, place);
		console.log(`  and a second start of it: ${second_.origin ? 'starts' : `refuses\n  ${second_.refusal.slice(0, 400)}`}`);
		if (second_.origin) await stop(second_);
		server = await start(newer, place);
		const back = await everything(server, room, member);
		const expected = withoutAdder(after)[first].items.map(item => item.id).concat(since.id).sort();
		assert.deepEqual(back[first].items.map(item => item.id).sort(), expected, 'forward again: every item is back');
		for (const item of after[first].items) assert.deepEqual(back[first].items.find(found => found.id === item.id), item);
		await stop(server);
		console.log('  and the newer build after it lists everything again, with who added it.');
	}
	// An order made by hand, in a directory where nothing else is new.
	const order = async server => (await ok(server, `/api/albums/${first}/items`, 'GET', undefined, member.token)).items.map(item => item.attachment_name);
	server = await start(newer, arranged);
	assert.deepEqual(await order(server), ['old-1.png', 'old-2.png']);
	await ok(server, `/api/albums/${first}/items/reorder`, 'PUT', { itemIds: [old[1].id, old[0].id] }, owner.token);
	await stop(server, 'SIGKILL');
	for (const [who, program] of [['newer', newer], ['older', older]]) {
		server = await start(program, arranged);
		assert.deepEqual(await order(server), ['old-2.png', 'old-1.png'], `the ${who} build after a crash`);
		await stop(server);
	}
	server = await start(older, arranged);
	await add(server, first, member, 'added-there.png');
	const there = await order(server);
	await stop(server);
	server = await start(newer, arranged);
	assert.deepEqual(await order(server), there, 'forward again');
	await add(server, first, member, 'added-here.png');
	assert.deepEqual(await order(server), [...there, 'added-here.png']);
	await stop(server);
	console.log(`An order made by hand: the older build shows it, also after a crash. An item added there: ${there.join(', ')}.`);
	console.log(`Album adder rehearsal passed (${root}).`);
} catch (error) {
	for (const child of running) child.kill('SIGKILL');
	console.error(error);
	process.exitCode = 1;
}
