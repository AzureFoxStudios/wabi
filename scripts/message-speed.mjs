// How long a message takes from sending until everybody has it, and what it costs:
// processor, disk, memory. On an empty throwaway server with accounts of its own.
//
//   node scripts/message-speed.mjs --server target/release/wabi-server
//   node scripts/message-speed.mjs --server target/debug/wabi-server --only quiet,rooms --seconds 5 --check
//
//   quiet   one person writes, 100 read; one message after the other
//   busy    50 write in one room at once, 100 read
//   rooms   100 rooms at once, 3 write and 5 read in each
//   big     one person writes five messages a second, --readers (4000) read
//   back    --back (1000) people come back in the same moment, as after a restart
//
// --check ends with an error when a message costs more than LIMITS below, or one is
// refused or lost. Times are only printed: they say more about the machine. To compare
// two versions run them in turns, several times, with nothing else running.
// Others: --label, --out FILE.json, --people, --port, --folder (on which disk), --pin (processors
// for the server, as for taskset), KEY=VALUE for the server.
import { spawn } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/** What one message may cost at most, in KB written to the disk. On ext4 it is 22, 3, 7 and 46: the more are waiting, the more share a save. */
const LIMITS = { quiet: 40, busy: 15, rooms: 25, big: 75 };
/** btrfs counts its own notes too: about 80 KB more for each save. */
const MORE_ON_BTRFS = 90;

const args = process.argv.slice(2);
const option = (name, or) => { const at = args.indexOf(`--${name}`); return at < 0 ? or : args[at + 1]; };
if (!option('server')) { console.error('Usage: node scripts/message-speed.mjs --server PROGRAM [--only quiet,busy,rooms,big,back] [--seconds 10] [--check]'); process.exit(2); }
const program = resolve(option('server')), label = option('label', 'speed'), seconds = Number(option('seconds', '10'));
const only = option('only', 'quiet,busy,rooms').split(','), port = Number(option('port', '3997'));
const env = Object.fromEntries(args.filter(arg => /^[A-Z][A-Z0-9_]*=/.test(arg)).map(pair => pair.split(/=(.*)/s).slice(0, 2)));
const sleep = ms => new Promise(done => setTimeout(done, ms));
const PASSWORD = 'Disposable-Speed-2026!';

// A sign-in is limited, and a hundred of them would be measured too: the test signs its own.
const key = randomBytes(48).toString('hex');
const base64url = value => Buffer.from(JSON.stringify(value)).toString('base64url');
function signIn(id, name) {
	const now = Math.floor(Date.now() / 1000);
	const body = `${base64url({ alg: 'HS256', typ: 'JWT' })}.${base64url({ sub: String(id), username: name, is_guest: false, iat: now, exp: now + 86_400, jti: `${randomUUID()}.${randomUUID()}`, stepup: false, token_type: 'access' })}`;
	return `${body}.${createHmac('sha256', key).update(body).digest('base64url')}`;
}
// Every client comes from an address of its own, as in life: limits count by address.
let lastAddress = 0;
const address = () => { const n = ++lastAddress; return `127.${10 + (n >> 16)}.${(n >> 8) & 255}.${(n & 255) || 1}`; };

const folder = mkdtempSync(join(option('folder', tmpdir()), 'wabi-speed-'));
const command = [...(option('pin') ? ['taskset', '-c', option('pin')] : []), program, '--data-dir', join(folder, 'data'), '--host', '127.0.0.1', '--port', String(port)];
const child = spawn(command[0], command.slice(1), {
	cwd: folder, stdio: ['ignore', 'pipe', 'pipe'],
	env: { PATH: process.env.PATH, HOME: folder, WABI_JWT_KEY: key, WABI_LOG_DIR: join(folder, 'logs'), WABI_RATE_LIMIT_RPS: '100000', WABI_RATE_LIMIT_BURST: '100000', ...env }
});
let log = '';
for (const out of [child.stdout, child.stderr]) out.on('data', chunk => { log = (log + chunk).slice(-200_000); });
const ended = new Promise(done => child.once('exit', done));
process.once('exit', () => { child.kill('SIGKILL'); rmSync(folder, { recursive: true, force: true }); });
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(signal, () => process.exit(1));
for (const began = Date.now(); !(await fetch(`http://127.0.0.1:${port}/readyz`).then(answer => answer.ok, () => false)); await sleep(20)) {
	if (child.exitCode !== null || Date.now() - began > 60_000) { console.error(log.slice(-3000)); throw new Error('the server did not start'); }
}
// taskset becomes the server, so it is the same process either way.
const pid = child.pid;

const api = (method, path, body, token) => new Promise((done, fail) => {
	const text = body ? JSON.stringify(body) : '';
	const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...(token ? { Authorization: `Bearer ${token}` } : {}) };
	const request = http.request({ host: '127.0.0.1', port, path, method, localAddress: address(), headers }, response => {
		const parts = [];
		response.on('data', part => parts.push(part));
		response.on('end', () => {
			const answer = Buffer.concat(parts).toString();
			if (response.statusCode >= 300) fail(new Error(`${method} ${path}: ${response.statusCode} ${answer.slice(0, 200)}`)); else done(answer ? JSON.parse(answer) : null);
		});
	});
	request.once('error', fail);
	request.end(text);
});

/** One live connection, as small as it can be: the test must not be slower than the server. */
class Client {
	constructor(token, onMessage) { this.token = token; this.onMessage = onMessage; this.waiting = []; this.buffer = null; }
	open() {
		return new Promise((done, fail) => {
			const socket = this.socket = net.connect({ port, host: '127.0.0.1', localAddress: address(), noDelay: true });
			socket.once('error', fail);
			socket.write(`GET /socket.io/?EIO=4&transport=websocket HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
			let head = Buffer.alloc(0);
			const first = chunk => {
				head = Buffer.concat([head, chunk]);
				const end = head.indexOf('\r\n\r\n');
				if (end < 0) return;
				if (!head.subarray(0, 12).toString().includes('101')) { fail(new Error(`refused: ${head.subarray(0, 200)}`)); return; }
				socket.off('data', first);
				socket.on('data', more => this.read(more));
				this.ready = done; this.failed = fail;
				if (head.length > end + 4) this.read(head.subarray(end + 4));
			};
			socket.on('data', first);
			setTimeout(() => fail(new Error('no connection within 30 s')), 30_000).unref();
		});
	}
	read(chunk) {
		const data = this.buffer ? Buffer.concat([this.buffer, chunk]) : chunk;
		let at = 0;
		for (;;) {
			if (data.length - at < 2) break;
			let size = data[at + 1] & 127, head = 2;
			if (size === 126) { if (data.length - at < 4) break; size = data.readUInt16BE(at + 2); head = 4; }
			else if (size === 127) { if (data.length - at < 10) break; size = Number(data.readBigUInt64BE(at + 2)); head = 10; }
			if (data.length - at < head + size) break;
			this.frame(data[at] & 15, data, at + head, size);
			at += head + size;
		}
		this.buffer = at === data.length ? null : Buffer.from(data.subarray(at));
	}
	frame(kind, data, start, size) {
		if (kind === 9) { this.write(data.subarray(start, start + size), 10); return; }
		if (kind === 8) { this.socket.destroy(); return; }
		const type = data[start];
		if (type === 0x30) { this.send(`40${JSON.stringify({ token: this.token })}`); return; }
		if (type === 0x32) { this.send('3'); return; }
		if (type !== 0x34) return;
		if (data[start + 1] === 0x30) { this.ready(this); return; }
		if (data[start + 1] === 0x34) { this.failed(new Error(data.subarray(start, start + size).toString())); return; }
		// 42["message",{…: the hot case, read without parsing.
		if (data[start + 4] === 0x6d && data[start + 11] === 0x22) { this.onMessage?.(data, start, size); return; }
		if (!this.waiting.length) return;
		const [name, value] = JSON.parse(data.subarray(start + 2, start + size));
		this.waiting = this.waiting.filter(wait => !(wait.name === name && wait.when(value) && (wait.done(value), true)));
	}
	write(payload, kind = 1) {
		const size = payload.length, mask = randomBytes(4);
		const head = size < 126 ? Buffer.from([128 | kind, 128 | size]) : Buffer.from([128 | kind, 254, size >> 8, size & 255]);
		const body = Buffer.allocUnsafe(size);
		for (let i = 0; i < size; i++) body[i] = payload[i] ^ mask[i & 3];
		this.socket.write(Buffer.concat([head, mask, body]));
	}
	send(text) { this.write(Buffer.from(text)); }
	emit(name, value) { this.send(`42${JSON.stringify([name, value])}`); }
	once(name, when = () => true) { return new Promise(done => this.waiting.push({ name, when, done })); }
	close() { this.socket?.destroy(); }
	/** Open a room: done when its newest messages are here, an error when the server says no. */
	async enter(room) {
		const answer = Promise.race([
			this.once('channel-messages').then(() => null),
			this.once('join-error').then(why => new Error(`room ${room}: ${why.error}`)),
			sleep(60_000).then(() => new Error(`room ${room}: no answer within 60 s`))
		]);
		this.emit('join-channel', room);
		const wrong = await answer;
		this.waiting = [];
		if (wrong) throw wrong;
	}
}
/** At most `most` of these at the same time. */
function slots(most) {
	let running = 0;
	const queue = [];
	return async task => {
		while (running >= most) await new Promise(go => queue.push(go));
		running++;
		try { return await task(); } finally { running--; queue.shift()?.(); }
	};
}

const read = name => readFileSync(`/proc/${pid}/${name}`, 'utf8');
/** Processor time of all threads so far, also of those that have ended, in ms. The system counts it in hundredths of a second. */
const processor = () => { const [user, own] = read('stat').split(') ').at(-1).split(' ').slice(11, 13).map(Number); return (user + own) * 10; };
/** The server's own memory, without files it shares with the system, in MB. */
const heap = () => Number(read('status').match(/^RssAnon:\s+(\d+)/m)[1]) / 1024;
/** What it gave the disk to write so far, in KB. */
const written = () => Number(read('io').match(/^write_bytes: (\d+)/m)[1]) / 1e3;
const at = (sorted, part) => sorted.length ? sorted[Math.max(0, Math.ceil(sorted.length * part) - 1)] : NaN;
/** The middle one, the slowest of a hundred and the slowest of all. */
const spread = list => { list.sort((a, b) => a - b); return [at(list, .5), at(list, .99), list.at(-1) ?? NaN]; };

const owner = await api('POST', '/api/auth/register', { username: 'speed_owner', password: PASSWORD });
const me = await api('GET', '/api/user/me', null, owner.accessToken);
const ownerId = me.id ?? me.user?.id ?? me.userId;
const people = [{ id: ownerId, token: signIn(ownerId, 'speed_owner') }];
for (let i = 1; i < Number(option('people', '101')); i++) {
	const joined = await api('POST', '/api/auth/register', { username: `speed_${i}`, password: PASSWORD });
	const id = JSON.parse(Buffer.from(joined.accessToken.split('.')[1], 'base64url')).sub;
	people.push({ id, token: signIn(id, `speed_${i}`) });
}
const rooms = [];
for (let i = 0; i < (only.includes('rooms') ? 100 : 1); i++) {
	const made = await api('POST', '/api/channels', { name: `speed-${i}`, channel_type: 'text' }, owner.accessToken);
	rooms.push(made.id ?? made.channel.id);
}
const members = new Map();
async function join_(who, room) {
	if (who.id === ownerId) return;
	const entry = `${who.id} ${room}`;
	if (!members.has(entry)) members.set(entry, api('POST', `/api/channels/${room}/join`, {}, who.token));
	await members.get(entry);
}

/** Goes on from one part to the next: a number that an account used before in the same room is a repeat to the server, and nobody hears of it again. */
let counter = 0;
/** Each writer sends the next message when the last one was accepted. */
async function measure(name, { of, readers, writers, forMs, every = 0, most = Infinity }) {
	const sent = new Map(), accepted = [], first = [], all = [];
	let refused = 0;
	const marker = Buffer.from('"clientMessageId":"');
	const onMessage = (data, start, size) => {
		const now = performance.now(), found = data.indexOf(marker, start);
		if (found < 0 || found > start + size) return;
		const id = data.latin1Slice(found + marker.length, found + marker.length + 12), message = sent.get(id);
		if (!message) return;
		first.push(now - message.at);
		if (--message.left === 0) { all.push(now - message.at); sent.delete(id); }
	};
	const groups = [], everybody = [], opening = [], slot = slots(100);
	let next = 0;
	for (const room of of) {
		const group = { room, readers: [], writers: [] };
		groups.push(group);
		for (let i = 0; i < readers + writers; i++) opening.push(slot(async () => {
			const who = people[next++ % people.length], client = new Client(who.token, i < readers ? onMessage : null);
			await join_(who, room); await client.open(); await client.enter(room);
			everybody.push(client);
			(i < readers ? group.readers : group.writers).push(client);
		}));
	}
	await Promise.all(opening);
	await sleep(1500);
	const before = { processor: processor(), heap: heap(), written: written() }, began = performance.now(), last = counter + most;
	await Promise.all(groups.flatMap(group => group.writers.map(async client => {
		while (performance.now() < began + forMs && counter < last) {
			const id = String(++counter).padStart(12, '0');
			const answer = Promise.race([
				client.once('message-accepted', value => value.clientMessageId === id).then(() => true),
				client.once('message-error', value => value.clientMessageId === id).then(() => false),
				sleep(20_000).then(() => null)
			]);
			const now = performance.now();
			sent.set(id, { at: now, left: group.readers.length });
			client.emit('message', { channelId: group.room, clientMessageId: id, type: 'text', text: `Message ${id}: the quick brown fox jumps over the lazy dog, and then some more.` });
			const ok = await answer;
			client.waiting = [];
			if (ok) accepted.push(performance.now() - now); else { refused++; sent.delete(id); }
			if (every) await sleep(Math.max(0, every - (performance.now() - now)));
		}
	})));
	const took = performance.now() - began;
	for (let i = 0; i < 200 && sent.size; i++) await sleep(25);
	const lost = sent.size, used = processor() - before.processor, now = heap();
	// What is folded into the file later belongs to the message too.
	await sleep(1500);
	const row = {
		name, messages: accepted.length, perSecond: accepted.length / took * 1000, accepted: spread(accepted), somebody: spread(first), everybody: spread(all),
		processorPer1000: used / accepted.length * 1000, diskEach: (written() - before.written) / accepted.length, heap: [before.heap, now], refused, lost
	};
	const ms = list => list.map(value => value.toFixed(1)).join(' / ');
	console.log(`${name.padEnd(6)} ${String(row.messages).padStart(6)} messages, ${row.perSecond.toFixed(0)} a second   accepted after ${ms(row.accepted)} ms   everybody has it after ${ms(row.everybody)} ms   processor ${row.processorPer1000.toFixed(0)} ms for 1,000   disk ${row.diskEach.toFixed(1)} KB each   memory ${row.heap.map(value => value.toFixed(0)).join(' -> ')} MB${refused ? `   REFUSED ${refused}` : ''}${lost ? `   LOST ${lost}` : ''}`);
	for (const client of everybody) client.close();
	return row;
}

/** Until each one who comes back sees the room again. */
async function comeBack(name, count) {
	const slot = slots(100), room = rooms[0];
	await Promise.all(people.map(who => slot(() => join_(who, room))));
	const clients = Array.from({ length: count }, (_, i) => new Client(people[i % people.length].token, null));
	const before = { processor: processor(), heap: heap() }, began = performance.now(), took = [];
	let refused = 0;
	await Promise.all(clients.map(async client => {
		try { await client.open(); await client.enter(room); took.push(performance.now() - began); } catch (error) { if (!refused++) console.error(`  refused: ${error.message}`); }
	}));
	const row = { name, people: count, seen: spread(took), processorPer1000: (processor() - before.processor) / took.length * 1000, heap: [before.heap, heap()], refused, lost: 0 };
	console.log(`${name.padEnd(6)} ${String(took.length).padStart(6)} people see their room again after ${row.seen.map(value => value.toFixed(0)).join(' / ')} ms   processor ${row.processorPer1000.toFixed(0)} ms for 1,000   memory ${row.heap.map(value => value.toFixed(0)).join(' -> ')} MB${refused ? `   REFUSED ${refused}` : ''}`);
	for (const client of clients) client.close();
	await sleep(1500);
	return row;
}

console.log(`${label}: ${people.length} accounts, ${rooms.length} rooms, ${heap().toFixed(0)} MB. Times: the middle one / the slowest of a hundred / the slowest of all.`);
const rows = [];
if (only.includes('quiet')) rows.push(await measure('quiet', { of: rooms.slice(0, 1), readers: 100, writers: 1, forMs: seconds * 1000, most: 1000 }));
if (only.includes('busy')) rows.push(await measure('busy', { of: rooms.slice(0, 1), readers: 100, writers: 50, forMs: seconds * 1000 }));
if (only.includes('rooms')) rows.push(await measure('rooms', { of: rooms, readers: 5, writers: 3, forMs: seconds * 1000 }));
if (only.includes('big')) rows.push(await measure('big', { of: rooms.slice(0, 1), readers: Number(option('readers', '4000')), writers: 1, forMs: seconds * 1000, every: 200 }));
if (only.includes('back')) rows.push(await comeBack('back', Number(option('back', '1000'))));
if (option('out')) writeFileSync(option('out'), JSON.stringify({ label, rows }, null, 1));
const stopping = performance.now();
child.kill('SIGTERM');
await Promise.race([ended, sleep(15_000)]);
console.log(`the server stopped after ${(performance.now() - stopping).toFixed(0)} ms`);
if (args.includes('--check')) {
	const more = statfsSync(folder).type === 0x9123683e ? MORE_ON_BTRFS : 0;
	const wrong = rows.flatMap(({ name, diskEach, refused, lost, messages }) => [
		...(messages === 0 ? [`${name}: no message was accepted`] : []),
		...(refused || lost ? [`${name}: ${refused} messages refused, ${lost} did not reach everybody`] : []),
		...(diskEach < 1 ? [`${name}: nothing reached a disk; --folder has to be on one, not in memory`] : []),
		...(diskEach > LIMITS[name] + more ? [`${name}: a message writes ${diskEach.toFixed(1)} KB to the disk, the limit is ${LIMITS[name] + more}`] : [])
	]);
	for (const line of wrong) console.error(line);
	process.exit(wrong.length ? 1 : 0);
}
process.exit(0);
