// What a room shows must be the same before and after the server restarts.
// Sends real Socket.IO messages (files, a GIF, an emoji, a reply, a mention),
// pins one, stops the server, starts it again on the same data and compares.
//
// Usage: node scripts/authority-message-restart-smoke.mjs --binary /absolute/wabi-server
// With --first-binary /absolute/older-server the older build writes the data
// and --binary opens it: a rehearsal of an upgrade. Things the older build
// never stored are then reported, not asserted.
import assert from 'node:assert/strict';
import { cp, mkdtemp, mkdir, chmod } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import net from 'node:net';

const { io } = createRequire(new URL('../frontend/package.json', import.meta.url))('socket.io-client');
const argument = name => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };
assert.ok(argument('--binary'), 'Usage: node scripts/authority-message-restart-smoke.mjs --binary /absolute/wabi-server');
const binary = resolve(argument('--binary'));
const firstBinary = resolve(argument('--first-binary') ?? binary);
const upgrade = firstBinary !== binary;
const root = await mkdtemp('/tmp/wabi-message-restart-');
await chmod(root, 0o700);
const pause = ms => new Promise(done => setTimeout(done, ms));
let running;

async function start(program, home = root) {
	const listener = net.createServer();
	await new Promise(done => listener.listen(0, '127.0.0.1', done));
	const port = listener.address().port;
	await new Promise(done => listener.close(done));
	await mkdir(home, { recursive: true });
	const child = spawn(program, ['--data-dir', `${home}/data`, '--host', '127.0.0.1', '--port', String(port)], {
		cwd: home, env: { PATH: process.env.PATH, WABI_UPLOADS_DIR: `${home}/uploads`, WABI_LOG_DIR: `${home}/logs` }, stdio: ['ignore', 'pipe', 'pipe']
	});
	const log = createWriteStream(`${root}/process-${Date.now()}.log`, { mode: 0o600 });
	child.stdout.pipe(log); child.stderr.pipe(log);
	running = child;
	const origin = `http://127.0.0.1:${port}`;
	for (let attempt = 0; attempt < 300; attempt++) {
		if (child.exitCode !== null) throw new Error(`Server exited before readiness; inspect ${root}`);
		try { if ((await fetch(`${origin}/readyz`)).ok) return { child, origin }; } catch { /* Starting. */ }
		await pause(100);
	}
	throw new Error(`Server did not become ready; inspect ${root}`);
}
async function stop(instance) {
	instance.child.kill('SIGTERM');
	await Promise.race([
		new Promise(done => instance.child.once('exit', done)),
		pause(15000).then(() => { throw new Error('Server did not stop'); })
	]);
	assert.equal(instance.child.exitCode, 0, 'clean shutdown');
}
async function api(instance, path, method = 'GET', body, token) {
	const response = await fetch(instance.origin + path, {
		method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
		body: body ? JSON.stringify(body) : undefined
	});
	assert.ok(response.ok, `${method} ${path}: ${response.status}`);
	return response.json();
}
async function connect(instance, token) {
	const socket = io(instance.origin, { auth: { token }, transports: ['websocket'], reconnection: false });
	await once(socket, 'connect');
	return socket;
}
function once(socket, event, matches = () => true) {
	return new Promise((done, fail) => {
		const timer = setTimeout(() => fail(new Error(`no ${event} within 10 seconds`)), 10000);
		const listener = payload => {
			if (!matches(payload)) return;
			clearTimeout(timer); socket.off(event, listener); done(payload);
		};
		socket.on(event, listener);
	});
}
async function send(socket, channelId, clientMessageId, message) {
	const accepted = once(socket, 'message-accepted', value => value.clientMessageId === clientMessageId);
	const refused = once(socket, 'message-error', value => value.clientMessageId === clientMessageId)
		.then(value => { throw new Error(`message refused: ${value.error}`); });
	refused.catch(() => {});
	socket.emit('message', { channelId, clientMessageId, type: 'text', ...message });
	return (await Promise.race([accepted, refused])).messageId;
}
async function room(socket, channelId) {
	const loaded = once(socket, 'channel-messages', value => value.channelId === channelId);
	socket.emit('join-channel', channelId);
	const joined = (await loaded).messages;
	const history = once(socket, 'history-loaded', value => value.requestId === 'restart-smoke');
	socket.emit('load-history', { channelId, limit: 50, requestId: 'restart-smoke' });
	return { joined, history: (await history).messages };
}
// Only what a person sees; absent and null mean the same thing to the app.
const seen = message => Object.fromEntries(['id', 'type', 'text', 'fileUrl', 'fileName', 'fileSize', 'files', 'gifUrl', 'emojiUrl',
	'emojiName', 'replyTo', 'isPinned', 'isSpoiler', 'isEdited', 'entities']
	.map(key => [key, key === 'files' ? message.files?.map(({ fileUrl, fileName, fileSize }) => ({ fileUrl, fileName, fileSize })) : message[key]])
	.filter(([, value]) => value !== undefined && value !== null && value !== false && !(Array.isArray(value) && !value.length)));

try {
	let instance = await start(firstBinary);
	const { accessToken: token } = await api(instance, '/api/auth/register', 'POST', { username: 'restart_fixture', password: 'Disposable-Restart-2026!' });
	const created = await api(instance, '/api/channels', 'POST', { name: 'restart-room', channel_type: 'text' }, token);
	const channelId = created.id ?? created.channel?.id;
	let socket = await connect(instance, token);
	await room(socket, channelId);
	const ids = {};
	ids.one = await send(socket, channelId, 'c1', { type: 'file', text: 'Shared: one.png', fileUrl: '/uploads/one.png', fileName: 'one.png', fileSize: 11 });
	ids.several = await send(socket, channelId, 'c2', {
		type: 'file', text: 'a picture and some notes', isSpoiler: true,
		files: [{ fileUrl: '/uploads/two.png', fileName: 'two.png', fileSize: 22, mimeType: 'image/png' }, { fileUrl: '/uploads/notes.txt', fileName: 'notes.txt', fileSize: 33 }]
	});
	ids.gif = await send(socket, channelId, 'c3', { type: 'gif', text: '', gifUrl: 'https://media.example.com/wave.gif' });
	ids.emoji = await send(socket, channelId, 'c4', { type: 'emoji', text: ':wave:', emojiUrl: '/uploads/wave.png', emojiName: 'wave' });
	ids.question = await send(socket, channelId, 'c5', { text: 'Who brings the cake?' });
	ids.answer = await send(socket, channelId, 'c6', { text: 'I do.', replyTo: ids.question });
	ids.place = await send(socket, channelId, 'c7', { text: 'Meet at the pond', entities: [{ kind: 'place', start: 8, end: 16, targetId: 'pond', label: 'the pond' }] });
	ids.unpinned = await send(socket, channelId, 'c8', { text: 'pinned for a moment' });
	const pin = async messageId => {
		const pinned = once(socket, 'message-pinned', value => value.messageId === messageId);
		socket.emit('toggle-pin-message', { channelId, messageId });
		return (await pinned).isPinned;
	};
	assert.equal(await pin(ids.question), true);
	assert.equal(await pin(ids.unpinned), true);
	assert.equal(await pin(ids.unpinned), false);
	const edited = once(socket, 'message-edited', value => value.messageId === ids.question);
	socket.emit('edit-message', { channelId, messageId: ids.question, newText: 'Who brings the big cake?' });
	await edited;
	const before = await room(socket, channelId);
	assert.equal(before.joined.length, 8);
	socket.disconnect();
	await stop(instance);

	instance = await start(binary);
	socket = await connect(instance, token);
	const after = await room(socket, channelId);
	if (upgrade) {
		console.log('Written by the older build, read by the newer one:');
		for (const message of after.joined) console.log(JSON.stringify(seen(message)));
		const one = after.joined.find(message => message.id === ids.one);
		assert.equal(one.type, 'file');
		assert.equal(one.fileUrl, '/uploads/one.png');
		assert.equal(after.joined.length, 8, 'every older message still opens');
	} else {
		assert.deepEqual(after.joined.map(seen), before.joined.map(seen), 'joining the room shows the same messages after a restart');
		assert.deepEqual(after.history.map(seen), before.joined.map(seen), 'loading history shows the same messages after a restart');
		assert.deepEqual(after.joined.filter(message => message.isPinned).map(message => message.id), [ids.question]);
	}
	// Pins are remembered for messages the running server never sent itself,
	// survive a later edit, and can be taken off again.
	assert.equal(await pin(ids.one), true, 'a message from before the restart can be pinned');
	await stop((socket.disconnect(), instance));
	instance = await start(binary);
	socket = await connect(instance, token);
	const last = (await room(socket, channelId)).joined.find(message => message.id === ids.one);
	assert.equal(last.isPinned, true);
	assert.equal(last.fileUrl, '/uploads/one.png', 'pinning keeps the file');
	const beforeBackup = (await room(socket, channelId)).joined.map(seen);
	socket.disconnect();
	await stop(instance);

	// A stopped backup of data that mixes both message layouts, restored
	// elsewhere, opens and shows the same room.
	const restored = `${root}/restored`;
	for (const part of ['data', 'uploads']) await cp(`${root}/${part}`, `${restored}/${part}`, { recursive: true }).catch(error => { if (error.code !== 'ENOENT') throw error; });
	instance = await start(binary, restored);
	socket = await connect(instance, token);
	assert.deepEqual((await room(socket, channelId)).joined.map(seen), beforeBackup, 'the restored backup shows the same messages');
	socket.disconnect();
	await stop(instance);
	console.log(`Message restart smoke passed (${root}).`);
} catch (error) {
	running?.kill('SIGTERM');
	console.error(error);
	process.exitCode = 1;
}
