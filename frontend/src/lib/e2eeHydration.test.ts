/**
 * Opening a conversation decrypts every loaded message at once. Each message used to ask the
 * server for the room status, so 40 messages meant 40 requests, which the API rate limit and a
 * remote connection turned into many seconds of raw envelopes on screen. These tests count the
 * requests: none when this device already has what it needs, one per conversation otherwise,
 * and one more (not one per message) when a new device or key period shows up.
 */
import { beforeEach, expect, mock, test } from 'bun:test';
import type { Message } from '$lib/socket-types';

const SERVER = 'https://wabi.test';
const ME = 3;
const SENDER_USER = 2;
const REALM = `${SERVER}|${ME}`;

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
function jwt(sub: number): string {
	const enc = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
	return `${enc({ alg: 'none' })}.${enc({ sub })}.sig`;
}

let store = new Map<string, string>();
(globalThis as any).localStorage = {
	getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
	setItem: (key: string, value: string) => { store.set(key, value); },
	removeItem: (key: string) => { store.delete(key); }
};
let statusRequests = 0;
let currentStatus: Record<string, unknown> = {};
(globalThis as any).fetch = async (url: string) => {
	if (String(url).includes('/api/e2ee/devices')) return new Response('{}', { status: 200 });
	statusRequests += 1;
	await new Promise((resolve) => setTimeout(resolve, 5)); // a request takes time; concurrent ones overlap
	return new Response(JSON.stringify(currentStatus), { status: 200 });
};

mock.module('$app/environment', () => ({ browser: true }));
mock.module('$lib/authSession', () => ({ keyOfAccount: () => null, onAuthSessionCleared: () => () => {}, getAuthToken: () => jwt(ME) }));
mock.module('$lib/api/authRefresh', () => ({ tryRefresh: async () => false }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => SERVER }));

const { E2EE_MESSAGE_PREFIX, prepareIncomingE2eeMessage } = await import('./e2ee');
const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();

type Device = { deviceId: string; signing: CryptoKeyPair; bundle: Record<string, unknown> };
async function device(deviceId: string): Promise<Device> {
	const signing = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
	const encryption = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
	return {
		deviceId, signing,
		bundle: {
			userId: SENDER_USER, deviceId, label: deviceId,
			encryptionPublicKey: b64(new Uint8Array(await subtle.exportKey('raw', encryption.publicKey))),
			signingPublicKey: b64(new Uint8Array(await subtle.exportKey('raw', signing.publicKey))),
			createdAt: '', lastSeenAt: '', revokedAt: null
		}
	};
}
const phone = await device('d_phone');
const laptop = await device('d_laptop');

let channel = '';
let counter = 0;
const roomKey = crypto.getRandomValues(new Uint8Array(32));

beforeEach(async () => {
	store = new Map();
	statusRequests = 0;
	channel = `dm-user-2-user-3-h${counter += 1}`;
	currentStatus = statusWith([phone]);
	await seedRoomKey(1, roomKey);
});

function statusWith(devices: Device[], epoch = 1) {
	return {
		enabled: true, epoch, membershipRevision: 'r1', currentMembershipRevision: 'r1', needsRekey: false,
		devices: devices.map((entry) => entry.bundle), missingUserIds: [], keyEnvelopes: [], downgradeAllowed: false
	};
}

async function seedRoomKey(epoch: number, key: Uint8Array) {
	const secretKey = `wabi:e2ee-wrap-secret:v1:${REALM}`;
	if (!store.has(secretKey)) store.set(secretKey, b64(crypto.getRandomValues(new Uint8Array(32))));
	const wrap = await subtle.importKey('raw', Buffer.from(store.get(secretKey)!, 'base64'), { name: 'AES-GCM' }, false, ['encrypt']);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ciphertext = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, wrap, key as BufferSource));
	store.set(`wabi:e2ee-room-key:v1:${REALM}:${channel}:${epoch}`, JSON.stringify({ iv: b64(iv), ciphertext: b64(ciphertext) }));
}

function pin(entry: Device) {
	store.set(`wabi:e2ee-pin:v1:${REALM}:${SENDER_USER}:${entry.deviceId}`, JSON.stringify({
		encryptionPublicKey: entry.bundle.encryptionPublicKey, signingPublicKey: entry.bundle.signingPublicKey
	}));
}

/** A real encrypted message, signed by `from`, exactly as a sending client builds it. */
async function encrypted(text: string, from: Device, index: number, epoch = 1): Promise<Message> {
	const key = await subtle.importKey('raw', roomKey, { name: 'AES-GCM' }, false, ['encrypt']);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const aad = enc.encode(['wabi-e2ee-payload-v1', channel, String(epoch), 'r1', from.deviceId].join('|'));
	const payload = enc.encode(JSON.stringify({ v: 1, text, type: 'text', options: {} }));
	const ciphertext = b64(new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, payload)));
	const body = { v: 1, room: channel, epoch, membershipRevision: 'r1', senderDeviceId: from.deviceId, iv: b64(iv), ciphertext };
	const canonical = ['wabi-e2ee-v1', body.room, String(body.epoch), body.membershipRevision, body.senderDeviceId, body.iv, body.ciphertext].join('|');
	const signature = b64(new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, from.signing.privateKey, enc.encode(canonical))));
	return { id: `m${index}`, text: `${E2EE_MESSAGE_PREFIX}${JSON.stringify({ ...body, signature })}`, userId: `user-${SENDER_USER}`, user: 'peer', timestamp: index } as unknown as Message;
}

async function openAll(messages: Message[]) {
	return Promise.all(messages.map((message) => prepareIncomingE2eeMessage(channel, message)));
}

test('with the sender pinned and the key cached, 40 messages open with no request at all', async () => {
	pin(phone);
	const messages = await Promise.all(Array.from({ length: 40 }, (_, i) => encrypted(`hello ${i}`, phone, i)));
	const opened = await openAll(messages);
	expect(opened.map((message) => message.text)).toEqual(messages.map((_, i) => `hello ${i}`));
	expect(opened.every((message) => message.e2eeVerified)).toBe(true);
	expect(statusRequests).toBe(0);
});

test('the first time, 40 messages share one status request, and later ones need none', async () => {
	const messages = await Promise.all(Array.from({ length: 40 }, (_, i) => encrypted(`first ${i}`, phone, i)));
	const opened = await openAll(messages);
	expect(opened.every((message) => message.e2eeVerified)).toBe(true);
	expect(statusRequests).toBe(1);
	// The sender is pinned now, so the next batch opens locally.
	await openAll(await Promise.all(Array.from({ length: 10 }, (_, i) => encrypted(`again ${i}`, phone, 100 + i))));
	expect(statusRequests).toBe(1);
});

test('a burst from a device the shared answer did not list asks once more, not once per message', async () => {
	await openAll([await encrypted('from the phone', phone, 1)]);
	expect(statusRequests).toBe(1);
	// The sender adds a laptop; the server now lists it.
	currentStatus = statusWith([phone, laptop]);
	const fromLaptop = await Promise.all(Array.from({ length: 8 }, (_, i) => encrypted(`laptop ${i}`, laptop, 10 + i)));
	const opened = await openAll(fromLaptop);
	expect(opened.map((message) => message.text)).toEqual(fromLaptop.map((_, i) => `laptop ${i}`));
	expect(statusRequests).toBe(2);
});

test('a device the server never lists stays unreadable, and is still a single extra request', async () => {
	await openAll([await encrypted('from the phone', phone, 1)]);
	const fromStranger = await Promise.all(Array.from({ length: 6 }, (_, i) => encrypted(`stranger ${i}`, laptop, 20 + i)));
	const opened = await openAll(fromStranger);
	expect(opened.every((message) => message.e2eeUnreadable === 'failed-check')).toBe(true);
	expect(opened.some((message) => String(message.text).startsWith(E2EE_MESSAGE_PREFIX))).toBe(false);
	expect(statusRequests).toBe(2);
});

test('a pinned device whose key changed on the server still fails, locally', async () => {
	// Pinned with the phone's real keys, but the message is signed by a different key claiming
	// to be the phone: the pinned key is used, so the signature fails.
	pin(phone);
	const impostor = { ...laptop, deviceId: 'd_phone' };
	const opened = await openAll([await encrypted('not really the phone', impostor, 1)]);
	expect(opened[0].e2eeUnreadable).toBe('failed-check');
	expect(statusRequests).toBe(0);
});
