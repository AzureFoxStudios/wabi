#!/usr/bin/env node
// Proof: a call that runs through the relay keeps running after its relay
// password ran out, and nobody can open a new relay connection with it.
//
//   node scripts/turn-credential-lifetime-proof.mjs [--password-seconds 15] [--seconds 45]
//
// Exit 0: proved. Exit 1: a step failed (named). Exit 77: coturn is not
// installed, nothing was proved. The relay runs on this computer only.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import dgram from 'node:dgram';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { coturnVersion, mintCredential, SKIPPED, SKIP_TEXT, startCoturn } from './lib/local-coturn.mjs';

const COOKIE = 0x2112a442;
export const METHOD = { allocate: 0x003, refresh: 0x004, send: 0x006, data: 0x007, permission: 0x008, channel: 0x009 };
const ATTR = { username: 0x0006, integrity: 0x0008, error: 0x0009, channel: 0x000c, lifetime: 0x000d, peer: 0x0012, data: 0x0013, realm: 0x0014, nonce: 0x0015, relayed: 0x0016, transport: 0x0019 };
const uint32 = value => { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(value); return bytes; };

/** STUN type word: the method's bits with the two class bits between them. */
export const messageType = (method, kind) => (method & 0xf) | ((method & 0x70) << 1) | ((method & 0xf80) << 2) |
	{ request: 0, indication: 0x010, success: 0x100, error: 0x110 }[kind];

export function encodeAttribute(type, value) {
	const head = Buffer.alloc(4);
	head.writeUInt16BE(type, 0);
	head.writeUInt16BE(value.length, 2);
	return Buffer.concat([head, value, Buffer.alloc((4 - (value.length % 4)) % 4)]);
}

export function encodeMessage(type, transaction, attributes, key = null) {
	const body = Buffer.concat(attributes);
	const head = Buffer.alloc(20);
	head.writeUInt16BE(type, 0);
	head.writeUInt16BE(body.length + (key ? 24 : 0), 2); // the signature counts itself
	head.writeUInt32BE(COOKIE, 4);
	transaction.copy(head, 8);
	const message = Buffer.concat([head, body]);
	return key ? Buffer.concat([message, encodeAttribute(ATTR.integrity, createHmac('sha1', key).update(message).digest())]) : message;
}

export const longTermKey = (username, realm, password) => createHash('md5').update(`${username}:${realm}:${password}`).digest();

/** XOR-PEER-ADDRESS for IPv4. */
export function encodeAddress(address, port) {
	const bytes = Buffer.alloc(8);
	bytes[1] = 1;
	bytes.writeUInt16BE(port ^ (COOKIE >>> 16), 2);
	bytes.writeUInt32BE((Buffer.from(address.split('.').map(Number)).readUInt32BE() ^ COOKIE) >>> 0, 4);
	return bytes;
}
export const decodeAddress = bytes => ({
	port: bytes.readUInt16BE(2) ^ (COOKIE >>> 16),
	address: [...uint32((bytes.readUInt32BE(4) ^ COOKIE) >>> 0)].join('.'),
});

export function decodeMessage(bytes) {
	const attributes = new Map();
	for (let at = 20; at + 4 <= 20 + bytes.readUInt16BE(2);) {
		const size = bytes.readUInt16BE(at + 2);
		attributes.set(bytes.readUInt16BE(at), bytes.subarray(at + 4, at + 4 + size));
		at += 4 + size + ((4 - (size % 4)) % 4);
	}
	const error = attributes.get(ATTR.error);
	return { type: bytes.readUInt16BE(0), transaction: bytes.subarray(8, 20).toString('hex'), attributes, code: error ? error[2] * 100 + error[3] : 0 };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** One relay connection as a browser holds it: one socket, one password, for its whole life. */
class RelayClient {
	constructor(relay, transport, password) {
		Object.assign(this, { relay, transport, ...password, realm: null, nonce: null, waiting: new Map(), received: [], buffer: Buffer.alloc(0) });
	}

	async open() {
		if (this.transport === 'udp') {
			this.socket = dgram.createSocket('udp4');
			this.socket.on('message', bytes => this.take(bytes));
			await new Promise(resolve => this.socket.bind(0, '127.0.0.1', resolve));
			this.write = bytes => this.socket.send(bytes, this.relay.port, this.relay.host);
			this.close = () => this.socket.close();
		} else {
			this.socket = net.connect(this.relay.port, this.relay.host);
			this.socket.on('error', () => {}); // seen as a request without an answer
			this.socket.on('data', bytes => {
				this.buffer = Buffer.concat([this.buffer, bytes]);
				while (this.buffer.length >= 4) {
					const channel = this.buffer[0] >= 0x40;
					const size = channel ? 4 + Math.ceil(this.buffer.readUInt16BE(2) / 4) * 4 : 20 + this.buffer.readUInt16BE(2);
					if (this.buffer.length < size) break;
					this.take(this.buffer.subarray(0, size));
					this.buffer = this.buffer.subarray(size);
				}
			});
			await new Promise((resolve, reject) => { this.socket.once('connect', resolve); this.socket.once('error', reject); });
			this.write = bytes => this.socket.write(bytes);
			this.close = () => this.socket.destroy();
		}
		return this;
	}

	take(bytes) {
		if (bytes[0] >= 0x40) { this.received.push(`channel ${bytes.subarray(4, 4 + bytes.readUInt16BE(2))}`); return; }
		const message = decodeMessage(bytes);
		if (message.type === messageType(METHOD.data, 'indication')) this.received.push(`plain ${message.attributes.get(ATTR.data)}`);
		else this.waiting.get(message.transaction)?.(message);
	}

	/** One question and its answer; a lost UDP packet is sent again. */
	async ask(method, attributes) {
		const transaction = randomBytes(12);
		const signed = this.realm ? [...attributes, encodeAttribute(ATTR.username, Buffer.from(this.username)),
			encodeAttribute(ATTR.realm, this.realm), encodeAttribute(ATTR.nonce, this.nonce)] : attributes;
		const bytes = encodeMessage(messageType(method, 'request'), transaction, signed,
			this.realm ? longTermKey(this.username, this.realm, this.credential) : null);
		const answer = new Promise(resolve => this.waiting.set(transaction.toString('hex'), resolve));
		try {
			for (let attempt = 0; attempt < 10; attempt++) {
				if (attempt === 0 || this.transport === 'udp') this.write(bytes);
				const reply = await Promise.race([answer, sleep(1000)]);
				if (reply) return reply;
			}
			throw new Error('the relay did not answer');
		} finally { this.waiting.delete(transaction.toString('hex')); }
	}

	/** Answers 401 (say who you are) and 438 (use this newer nonce) once each, as a browser does. */
	async request(method, attributes) {
		let reply = await this.ask(method, attributes);
		if ((reply.code === 401 && !this.realm) || reply.code === 438) {
			if (reply.code === 438) this.newNonces = (this.newNonces ?? 0) + 1;
			this.realm = Buffer.from(reply.attributes.get(ATTR.realm));
			this.nonce = Buffer.from(reply.attributes.get(ATTR.nonce));
			reply = await this.ask(method, attributes);
		}
		return reply;
	}

	async must(step, method, attributes) {
		const reply = await this.request(method, attributes);
		if (reply.code) throw new Error(`${step}: the relay refused with ${reply.code}`);
		return reply;
	}

	allocate() { return this.request(METHOD.allocate, [encodeAttribute(ATTR.transport, Buffer.from([17, 0, 0, 0]))]); }
	refresh() { return this.must('keep the relay connection', METHOD.refresh, [encodeAttribute(ATTR.lifetime, uint32(600))]); }
	permit(step, peer) { return this.must(step, METHOD.permission, [encodeAttribute(ATTR.peer, encodeAddress(peer.address, 0))]); }
	bindChannel(step, peer, number) {
		return this.must(step, METHOD.channel, [encodeAttribute(ATTR.channel, uint32(number << 16)), encodeAttribute(ATTR.peer, encodeAddress(peer.address, peer.port))]);
	}
	sendPlain(peer, text) {
		this.write(encodeMessage(messageType(METHOD.send, 'indication'), randomBytes(12),
			[encodeAttribute(ATTR.peer, encodeAddress(peer.address, peer.port)), encodeAttribute(ATTR.data, Buffer.from(text))]));
	}
	sendChannel(number, text) {
		const bytes = encodeAttribute(number, Buffer.from(text));
		this.write(this.transport === 'udp' ? bytes.subarray(0, 4 + Buffer.byteLength(text)) : bytes);
	}
}

/** The other person: answers everything with "back <text>". */
async function openPeer(address) {
	const socket = dgram.createSocket('udp4');
	const received = new Set();
	socket.on('message', (bytes, from) => { received.add(String(bytes)); socket.send(`back ${bytes}`, from.port, from.address); });
	await new Promise((resolve, reject) => socket.once('error', reject).bind(0, address, resolve));
	return { address, port: socket.address().port, received, close: () => socket.close() };
}

let packet = 0;
/** Data there and back again. A lost packet is repeated; ten in a row mean it stopped. */
async function roundTrip(client, peer, way, send) {
	const names = [];
	for (let attempt = 0; attempt < 10; attempt++) {
		const text = `packet ${++packet}`;
		names.push(text);
		send(text);
		for (let wait = 0; wait < 20; wait++) {
			if (names.some(name => peer.received.has(name) && client.received.some(line => line.endsWith(` back ${name}`)))) return true;
			await sleep(50);
		}
	}
	return false;
}

export async function prove({ transport, passwordSeconds, seconds, say = console.log }) {
	// Short times, so that keeping the connection really is needed several
	// times within the proof. A browser does the same every few minutes.
	const relay = await startCoturn({ extra: ['stale-nonce=7', 'permission-lifetime=12', 'channel-lifetime=12'] });
	const open = [];
	const check = (condition, step) => { if (!condition) throw new Error(step); };
	try {
		const connect = async password => { const client = await new RelayClient(relay, transport, password).open(); open.push(client); return client; };
		const first = await openPeer('127.0.0.1'); open.push(first);
		const later = await openPeer('127.0.0.2'); open.push(later);
		const forgotten = await openPeer('127.0.0.3'); open.push(forgotten);
		const started = Date.now();
		const expiry = Math.floor(started / 1000) + passwordSeconds;
		const password = mintCredential(relay.secret, 1, expiry);
		const expired = () => Date.now() / 1000 > expiry + 1; // coturn counts whole seconds
		const age = () => `${Math.round((Date.now() - started) / 1000)} s`;

		const call = await connect(password);
		check((await call.allocate()).code === 0, 'open a relay connection while the password is good');
		await call.permit('permission for the other person', first);
		await call.bindChannel('channel to the other person', first, 0x4001);
		await call.permit('permission that is then left alone', forgotten);
		check(await roundTrip(call, forgotten, 'plain', text => call.sendPlain(forgotten, text)), 'data to the third address while its permission is fresh');
		const second = await connect(password);
		check((await second.allocate()).code === 0, 'a second relay connection while the password is good');
		check(!expired(), 'this computer was too slow: the password ran out during the first steps. Try a larger --password-seconds');
		say(`  ${age()}: connected; the password runs out at ${passwordSeconds} s`);

		let rounds = 0;
		let laterOpen = false;
		while (Date.now() - started < seconds * 1000 || rounds < 3) {
			await call.refresh();
			await call.permit('renew the permission', first);
			await call.bindChannel('renew the channel', first, 0x4001);
			check(await roundTrip(call, first, 'plain', text => call.sendPlain(first, text)), `plain data stopped at ${age()}`);
			check(await roundTrip(call, first, 'channel', text => call.sendChannel(0x4001, text)), `channel data stopped at ${age()}`);
			if (expired()) {
				rounds++;
				if (!laterOpen) {
					// What a call needs when the other person comes back from a new address.
					await call.permit('new permission after the password ran out', later);
					await call.bindChannel('new channel after the password ran out', later, 0x4002);
					laterOpen = true;
					say(`  ${age()}: password ran out; new permission and new channel accepted on the open connection`);
				} else {
					await call.permit('renew the later permission', later);
					await call.bindChannel('renew the later channel', later, 0x4002);
				}
				check(await roundTrip(call, later, 'channel', text => call.sendChannel(0x4002, text)), `data to the new address stopped at ${age()}`);
			}
			await sleep(3000);
		}
		check(call.newNonces > 1, 'the relay never asked for a new signature, so that part was not tested');
		check(relay.renewals() > 1, 'the relay\'s log shows no renewed relay connection');
		// The control for all of the above: what is not renewed does stop.
		call.sendPlain(forgotten, 'not renewed');
		await sleep(1500);
		check(!forgotten.received.has('not renewed'), 'a permission that nobody renewed still worked, so the renewals above prove nothing');
		say(`  ${age()}: data still arrives both ways, ${rounds} rounds after the password ran out; ${call.newNonces} new signatures were needed`);

		const refused = await (await connect(password)).allocate();
		check(refused.code === 401, `a new relay connection with the expired password got ${refused.code || 'accepted'} instead of 401`);
		const fresh = mintCredential(relay.secret, 1, Math.floor(Date.now() / 1000) + 600);
		check((await (await connect(fresh)).allocate()).code === 0, 'a new relay connection with a fresh password');
		say(`  ${age()}: a new connection with the expired password is refused (401), with a fresh one accepted`);
	} catch (error) {
		throw new Error(`${error.message}\n--- end of the relay's log ---\n${relay.log()}`);
	} finally {
		for (const item of open) item.close();
		await relay.stop();
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const number = (name, fallback) => {
		const at = process.argv.indexOf(name);
		const value = at < 0 ? fallback : Number(process.argv[at + 1]);
		if (!Number.isInteger(value) || value < 5) { console.error(`${name} needs a whole number of seconds, 5 or more`); process.exit(2); }
		return value;
	};
	const passwordSeconds = number('--password-seconds', 15);
	const seconds = number('--seconds', 45);
	const version = coturnVersion();
	if (!version) { console.error(SKIP_TEXT); process.exit(SKIPPED); }
	console.log(`coturn ${version}`);
	try {
		// Side by side, each with a relay of its own; both finish and clean up before the verdict.
		const results = await Promise.allSettled(['udp', 'tcp'].map(transport => prove({ transport, passwordSeconds, seconds,
			say: line => console.log(`  ${transport.toUpperCase()} ${line.trim()}`) }).catch(error => { throw new Error(`over ${transport}: ${error.message}`); })));
		for (const result of results) if (result.status === 'rejected') throw result.reason;
		console.log('PROVED: an open relay connection outlives its password; an expired password opens nothing new.');
	} catch (error) { console.error(`FAILED: ${error.message}`); process.exit(1); }
}
