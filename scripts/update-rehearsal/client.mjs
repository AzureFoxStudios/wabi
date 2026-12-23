// A made-up person (or bot) who uses a server through its real doors.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import { createRequire } from 'node:module';
import { pause } from './server.mjs';

const { io } = createRequire(new URL('../../frontend/package.json', import.meta.url))('socket.io-client');
export const PASSWORD = 'Made-Up-Password-2026!';
const encoder = new TextEncoder();
const b64 = bytes => Buffer.from(bytes).toString('base64');
const random = size => crypto.getRandomValues(new Uint8Array(size));

/** Status and body, never thrown: a refusal is an answer too. */
export async function call(server, path, { method = 'GET', body, form, bytes, token, scheme = 'Bearer', headers = {} } = {}) {
	const request = {
		method,
		headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `${scheme} ${token}` } : {}), ...headers },
		body: form ?? bytes ?? (body !== undefined ? JSON.stringify(body) : undefined)
	};
	const response = await fetch(server.origin + path, request);
	const raw = Buffer.from(await response.arrayBuffer());
	const type = response.headers.get('content-type') ?? '';
	let answer = raw;
	if (type.includes('json')) { try { answer = JSON.parse(raw); } catch { /* Kept as it came. */ } }
	else if (type.startsWith('text/')) answer = raw.toString();
	return { status: response.status, body: answer, type, raw };
}

export function once(socket, event, matches = () => true, seconds = 20) {
	return new Promise((done, fail) => {
		const finish = (settle, value) => { clearTimeout(timer); socket.off(event, listen); settle(value); };
		const timer = setTimeout(() => finish(fail, new Error(`no "${event}" within ${seconds} seconds (${matches})`)), seconds * 1000);
		const listen = value => { if (matches(value)) finish(done, value); };
		socket.on(event, listen);
	});
}

export class Person {
	constructor(name, server) { this.name = name; this.server = server; this.sent = 0; }

	/** The same person on another server program with the same data. */
	on(server) {
		const next = Object.assign(new Person(this.name, server), this, { server, socket: undefined, stepup: undefined });
		return next;
	}
	async register(extra = {}) { return this.#signed(await this.#door('/api/auth/register', { username: this.name, password: PASSWORD, ...extra })); }
	/**
	 * A sign-in lasts fifteen minutes and a rehearsal longer. This is the same
	 * sign-in (same person, session and time) with a later end, signed with the key
	 * of the made-up server. That a real one can be renewed is asked for separately.
	 */
	lasting(secret) {
		if (this.bot || !this.token) return this;
		const [head, body] = this.token.split('.');
		const claims = { ...JSON.parse(Buffer.from(body, 'base64url')), exp: Math.floor(Date.now() / 1000) + 6 * 3600 };
		const text = `${head}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`;
		this.token = `${text}.${createHmac('sha256', secret).update(text).digest('base64url')}`;
		return this;
	}
	async signIn(password = this.password ?? PASSWORD) { return this.#signed(await this.#door('/api/auth/login', { username: this.name, password })); }
	async guest() { return this.#signed(await this.#door('/api/auth/guest', { username: this.name })); }
	#signed(answer) {
		this.token = answer.accessToken; this.refresh = answer.refreshToken;
		this.id = Number(JSON.parse(Buffer.from(this.token.split('.')[1], 'base64url')).sub);
		return this;
	}
	/** Live connections come from this person's own address too: the server counts how many one address opens. */
	get #home() { return new http.Agent({ localAddress: this.from }); }
	/** This machine has millions of addresses that begin with 127. One each, because sign-ups are limited by address. */
	get from() { let sum = 7; for (const letter of this.name) sum = (sum * 33 + letter.charCodeAt(0)) >>> 0; return `127.${1 + (sum % 250)}.${(sum >>> 8) & 255}.${1 + ((sum >>> 16) % 250)}`; }
	call(path, options = {}) { return call(this.server, path, { token: this.token, scheme: this.bot ? 'Bot' : 'Bearer', ...options }); }
	/** Sign-ups and sign-ins, from this person's own address. */
	#door(path, body) {
		return new Promise((done, fail) => {
			const text = JSON.stringify(body);
			const request = http.request(this.server.origin + path, { method: 'POST', localAddress: this.from, agent: false, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) } }, async response => {
				const parts = []; for await (const part of response) parts.push(part);
				const answer = Buffer.concat(parts).toString();
				if (response.statusCode < 300) done(JSON.parse(answer)); else fail(new Error(`${this.name}: ${path} answered ${response.statusCode} ${answer.slice(0, 300)}`));
			});
			request.on('error', fail); request.end(text);
		});
	}
	async ok(path, options) {
		const answer = await this.call(path, options);
		assert.ok(answer.status < 300, `${this.name}: ${options?.method ?? 'GET'} ${path} answered ${answer.status} ${JSON.stringify(answer.body)?.slice(0, 400)}`);
		return answer.body;
	}
	post(path, body = {}) { return this.ok(path, { method: 'POST', body }); }
	put(path, body = {}) { return this.ok(path, { method: 'PUT', body }); }
	patch(path, body = {}) { return this.ok(path, { method: 'PATCH', body }); }
	remove(path, body) { return this.ok(path, { method: 'DELETE', body }); }

	/** Headers that prove the password again, as the app does before a sensitive change. */
	async proven() {
		if (!this.stepup || Date.now() > this.stepup.until) {
			const answer = await this.post('/api/auth/stepup', { password: this.password ?? PASSWORD });
			this.stepup = { token: answer.stepupToken ?? answer.stepup_token ?? answer.token, until: Date.now() + 60_000 };
			assert.ok(this.stepup.token, 'the server gave no proof of the password');
		}
		return { 'X-Stepup-Token': this.stepup.token };
	}
	async provenPost(path, body, method = 'POST') { return this.ok(path, { method, body, headers: await this.proven() }); }

	async upload(name, mime, bytes, path = '/api/upload', fields = {}) {
		const form = new FormData();
		for (const [key, value] of Object.entries(fields)) form.append(key, value);
		form.append('file', new Blob([bytes], { type: mime }), name);
		return this.ok(path, { method: 'POST', form });
	}

	/** Opens the live connection and waits for the first full picture. */
	async connect() {
		const socket = io(this.server.origin, { auth: { token: this.token }, transports: ['websocket'], reconnection: false, forceNew: true, agent: this.#home });
		this.socket = socket;
		socket.on('connect', () => socket.emit('join', this.name));
		const refused = new Promise((_, fail) => { for (const event of ['connect_error', 'disconnect', 'auth-required']) socket.on(event, why => fail(new Error(`no live connection: ${event} ${why?.message ?? why?.reason ?? why}`))); });
		refused.catch(() => {});
		this.init = await Promise.race([once(socket, 'init'), refused]);
		return this;
	}
	disconnect() { this.socket?.disconnect(); this.socket = undefined; }
	/** Sends an event and waits for the answer that belongs to it, or for the refusal. */
	async ask(event, payload, answer, matches = () => true, refusal) {
		const good = once(this.socket, answer, matches);
		const watched = [good];
		if (refusal) {
			const bad = once(this.socket, refusal).then(value => { throw new Error(`${this.name}: ${event} refused: ${JSON.stringify(value)}`); });
			bad.catch(() => {}); watched.push(bad);
		}
		good.catch(() => {});
		payload === undefined ? this.socket.emit(event) : this.socket.emit(event, payload);
		return Promise.race(watched);
	}
	async say(channelId, message) {
		const clientMessageId = `${this.name}-${process.pid}-${++this.sent}`;
		const mine = value => value.clientMessageId === clientMessageId;
		const accepted = once(this.socket, 'message-accepted', mine);
		const refused = once(this.socket, 'message-error', mine).then(value => { throw new Error(`${this.name}: message refused: ${value.error}`); });
		refused.catch(() => {}); accepted.catch(() => {});
		this.socket.emit('message', { channelId, clientMessageId, type: 'text', ...(typeof message === 'string' ? { text: message } : message) });
		return (await Promise.race([accepted, refused])).messageId;
	}
	async enter(channelId) {
		return (await this.ask('join-channel', channelId, 'channel-messages', value => value.channelId === channelId, 'join-error')).messages;
	}
	/** Every message of a room, page by page. A community room gives only its last hundred; see stored.mjs for the rest. */
	async wholeHistory(channelId) {
		const pages = [];
		let beforeMessageId;
		for (let page = 0; page < 5000; page++) {
			const requestId = `${this.name}-${++this.sent}`;
			const { messages } = await this.ask('load-history', { channelId, limit: 100, requestId, ...(beforeMessageId ? { beforeMessageId } : {}) }, 'history-loaded', value => value.requestId === requestId);
			if (!messages.length || messages[0].id === pages[0]?.[0].id) break;
			pages.unshift(messages);
			beforeMessageId = messages[0].id;
		}
		return pages.flat();
	}
	group(event, payload) {
		const requestId = crypto.randomUUID();
		return this.ask(event, { requestId, ...payload }, 'group-operation-result', value => value.requestId === requestId)
			.then(value => { assert.ok(value.ok, `${event}: ${JSON.stringify(value)}`); return value; });
	}

	// Encrypted private chats, with the same formats as frontend/src/lib/e2ee.ts.
	async makeDevice() {
		const dh = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
		const signing = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
		const raw = async key => b64(await crypto.subtle.exportKey('raw', key));
		this.device = { deviceId: `d_${crypto.randomUUID().replaceAll('-', '')}`, dh, signing, keys: {} };
		await this.post('/api/e2ee/devices', { deviceId: this.device.deviceId, label: 'made-up device', encryptionPublicKey: await raw(dh.publicKey), signingPublicKey: await raw(signing.publicKey) });
		return this;
	}
	async #sign(text) { return b64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, this.device.signing.privateKey, encoder.encode(text))); }
	async #wrapping(privateKey, publicKey, salt, info) {
		const other = await crypto.subtle.importKey('raw', Buffer.from(publicKey, 'base64'), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
		const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: other }, privateKey, 256);
		const base = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
		return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode(info) }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
	}
	/** Makes a new room key for everybody's devices and switches encryption on (or renews the key). */
	async encryptRoom(channelId) {
		const status = await this.ok(`/api/e2ee/channels/${channelId}`);
		const epoch = status.enabled ? status.epoch + 1 : 1;
		const revision = status.currentMembershipRevision;
		const key = random(32);
		const envelopes = [];
		for (const { userId, deviceId, encryptionPublicKey } of status.devices) {
			const once_ = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
			const [salt, iv] = [random(16), random(12)];
			const wrapping = await this.#wrapping(once_.privateKey, encryptionPublicKey, salt, `wabi-room-key-v1|${channelId}|${epoch}|${revision}|${deviceId}`);
			const envelope = {
				recipientUserId: userId, recipientDeviceId: deviceId, ephemeralPublicKey: b64(await crypto.subtle.exportKey('raw', once_.publicKey)),
				salt: b64(salt), iv: b64(iv), ciphertext: b64(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, wrapping, key)), senderDeviceId: this.device.deviceId
			};
			envelope.signature = await this.#sign(['wabi-room-key-v1', channelId, epoch, revision, userId, deviceId, envelope.ephemeralPublicKey, envelope.salt, envelope.iv, envelope.ciphertext, this.device.deviceId].join('|'));
			envelopes.push(envelope);
		}
		await this.post(`/api/e2ee/channels/${channelId}/${status.enabled ? 'rekey' : 'enable'}`, { senderDeviceId: this.device.deviceId, epoch, membershipRevision: revision, envelopes });
	}
	async #roomKey(channelId) {
		const status = await this.ok(`/api/e2ee/channels/${channelId}`);
		const held = this.device.keys[`${channelId}|${status.epoch}`];
		if (held) return { status, key: held };
		const envelope = status.keyEnvelopes.find(entry => entry.recipientDeviceId === this.device.deviceId);
		assert.ok(envelope, `${this.name} got no key for ${channelId}`);
		const wrapping = await this.#wrapping(this.device.dh.privateKey, envelope.ephemeralPublicKey, Buffer.from(envelope.salt, 'base64'), `wabi-room-key-v1|${channelId}|${status.epoch}|${status.membershipRevision}|${this.device.deviceId}`);
		const clear = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(envelope.iv, 'base64') }, wrapping, Buffer.from(envelope.ciphertext, 'base64'));
		const key = await crypto.subtle.importKey('raw', clear, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
		this.device.keys[`${channelId}|${status.epoch}`] = key;
		return { status, key };
	}
	async whisper(channelId, text, options = {}) {
		const { status, key } = await this.#roomKey(channelId);
		const iv = random(12);
		const aad = encoder.encode(['wabi-e2ee-payload-v1', channelId, status.epoch, status.membershipRevision, this.device.deviceId].join('|'));
		const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, encoder.encode(JSON.stringify({ v: 1, text, type: 'text', options })));
		const envelope = { v: 1, room: channelId, epoch: status.epoch, membershipRevision: status.membershipRevision, senderDeviceId: this.device.deviceId, iv: b64(iv), ciphertext: b64(sealed) };
		envelope.signature = await this.#sign(['wabi-e2ee-v1', channelId, status.epoch, status.membershipRevision, this.device.deviceId, envelope.iv, envelope.ciphertext].join('|'));
		return this.say(channelId, { text: `wabi-e2ee-v1:${JSON.stringify(envelope)}`, encrypted: true });
	}
	/** What an encrypted message says to the person holding the key. */
	async unwhisper(channelId, content) {
		const envelope = JSON.parse(content.slice('wabi-e2ee-v1:'.length));
		await this.#roomKey(channelId);
		const key = this.device.keys[`${channelId}|${envelope.epoch}`];
		if (!key) return null;
		const aad = encoder.encode(['wabi-e2ee-payload-v1', channelId, envelope.epoch, envelope.membershipRevision, envelope.senderDeviceId].join('|'));
		const clear = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(envelope.iv, 'base64'), additionalData: aad }, key, Buffer.from(envelope.ciphertext, 'base64'));
		return JSON.parse(Buffer.from(clear)).text;
	}
}

/** Runs jobs side by side, a few at a time. */
export async function together(items, width, job) {
	const results = [];
	let next = 0;
	await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
		while (next < items.length) { const at = next++; results[at] = await job(items[at], at); }
	}));
	return results;
}
export { pause };
