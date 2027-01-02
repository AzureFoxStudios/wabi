import { beforeEach, expect, mock, setSystemTime, test } from 'bun:test';
import type { Message } from '$lib/socket-types';

const SERVER = 'https://wabi.test';
const ME = 3;
const SENDER_USER = 2;
const SENDER_DEVICE = 'd_sender';
const REALM = `${SERVER}|${ME}`;

function b64(bytes: Uint8Array): string { return Buffer.from(bytes).toString('base64'); }
function jwt(sub: number): string {
	const enc = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
	return `${enc({ alg: 'none' })}.${enc({ sub })}.sig`;
}

// A plain Map-backed localStorage and a switchable fetch: the code under test
// reads both through globals, so no module-internal state is poked.
let store = new Map<string, string>();
(globalThis as any).localStorage = {
	getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
	setItem: (key: string, value: string) => { store.set(key, value); },
	removeItem: (key: string) => { store.delete(key); },
};
let token: string | null = jwt(ME);
let roomStatus: () => Response = () => new Response('{}', { status: 500 });
let registeredDeviceId = '';
(globalThis as any).fetch = async (url: string, init?: RequestInit) => {
	if (String(url).includes('/api/e2ee/devices')) {
		registeredDeviceId = JSON.parse(String(init?.body)).deviceId;
		return new Response('{}', { status: 200 });
	}
	return roomStatus();
};

mock.module('$app/environment', () => ({ browser: true }));
mock.module('$lib/authSession', () => ({ keyOfAccount: () => null, onAuthSessionCleared: () => () => {}, getAuthToken: () => token }));
let refresh = async () => false;
mock.module('$lib/api/authRefresh', () => ({ tryRefresh: () => refresh() }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => SERVER }));

const { askStanding, E2EE_MESSAGE_PREFIX, decryptAttachmentBlob, enableE2eeRoom, encryptAttachmentForChannel, encryptMessageForChannel, forgetReadable, getE2eeRoomStatus, knownReadable, prepareIncomingE2eeMessage, standing, storedE2eeRoomStatus } = await import('./e2ee');
const { isE2eeObserved } = await import('./e2eeEnvelope');
const { E2eeUnansweredError } = await import('./e2eeSendFailure');
const { connected, socket } = await import('./socketConnectionState');
const { noteKnowsRepeats } = await import('./messageDelivery');
connected.set(true);
/** A new connection, and this account is signed in over it. */
function newLine(): void { const sock = {}; noteKnowsRepeats(sock, undefined); socket.set(sock as never); }

const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();
const signingPair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const otherPair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const senderSigningPublic = b64(new Uint8Array(await subtle.exportKey('raw', signingPair.publicKey)));
const senderEncryptionPublic = b64(new Uint8Array(await subtle.exportKey('raw',
	(await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])).publicKey)));

const senderBundle = {
	userId: SENDER_USER, deviceId: SENDER_DEVICE, label: 'x',
	encryptionPublicKey: senderEncryptionPublic, signingPublicKey: senderSigningPublic,
	createdAt: '', lastSeenAt: '', revokedAt: null,
};

let channel = '';
let counter = 0;
beforeEach(() => {
	store = new Map();
	token = jwt(ME);
	channel = `dm-user-2-user-3-${counter += 1}`;
	setStatus({});
	socket.set(null);
});

// The client registers this device once and caches the identity in memory, so register it up
// front and keep its id for the tests that address a room-key envelope to this device.
setStatus({});
await prepareIncomingE2eeMessage('warmup', message(await envelopeText({ room: 'warmup' })));

function setStatus(over: Record<string, unknown>) {
	const status = {
		enabled: true, epoch: 1, membershipRevision: 'r1', currentMembershipRevision: 'r1', needsRekey: false,
		devices: [senderBundle], missingUserIds: [], keyEnvelopes: [], downgradeAllowed: false, ...over,
	};
	roomStatus = () => new Response(JSON.stringify(status), { status: 200 });
}

function message(text: string, userId: unknown = `user-${SENDER_USER}`): Message {
	return { id: 'm1', text, userId, user: 'wabi', timestamp: 0 } as unknown as Message;
}

/** Signed with the same canonical string the client verifies. */
async function envelopeText(over: Record<string, unknown> = {}, signWith: CryptoKey = signingPair.privateKey, ciphertext?: string) {
	const body = {
		v: 1, room: channel, epoch: 1, membershipRevision: 'r1', senderDeviceId: SENDER_DEVICE,
		iv: b64(crypto.getRandomValues(new Uint8Array(12))),
		ciphertext: ciphertext ?? b64(crypto.getRandomValues(new Uint8Array(32))),
		...over,
	} as any;
	const canonical = ['wabi-e2ee-v1', body.room, String(body.epoch), body.membershipRevision, body.senderDeviceId, body.iv, body.ciphertext].join('|');
	const signature = b64(new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signWith, enc.encode(canonical))));
	return `${E2EE_MESSAGE_PREFIX}${JSON.stringify({ ...body, signature })}`;
}

/** Put a room key where this device would have cached it. */
async function seedRoomKey(epoch: number, key: Uint8Array) {
	const secret = crypto.getRandomValues(new Uint8Array(32));
	store.set(`wabi:e2ee-wrap-secret:v1:${REALM}`, b64(secret));
	const wrap = await subtle.importKey('raw', secret, { name: 'AES-GCM' }, false, ['encrypt']);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ciphertext = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, wrap, key as BufferSource));
	store.set(`wabi:e2ee-room-key:v1:${REALM}:${channel}:${epoch}`, JSON.stringify({ iv: b64(iv), ciphertext: b64(ciphertext) }));
}

const NO_KEY_TEXT = 'This device doesn’t have the key';
const FAILED_TEXT = 'This message failed a check on this device';

function expectNoKey(prepared: any) {
	expect(prepared.e2eeUnreadable).toBe('no-key');
	expect(prepared.text).toBe(NO_KEY_TEXT);
	expectSafe(prepared);
}
function expectFailedCheck(prepared: any) {
	expect(prepared.e2eeUnreadable).toBe('failed-check');
	expect(prepared.text).toBe(FAILED_TEXT);
	expectSafe(prepared);
}
function expectSafe(prepared: any) {
	expect(prepared.e2eeVerified).toBe(false);
	expect(prepared.text).not.toContain(E2EE_MESSAGE_PREFIX);
	expect(prepared.text.toLowerCase()).not.toContain('end-to-end');
	expect(prepared.id).toBe('m1');
	expect(prepared.e2eeError).toBeTruthy();
	// This client saw an envelope it could not open: its content stays on the device.
	expect(isE2eeObserved(prepared)).toBe(true);
}

// ---- class "failed-check": the message failed a check -------------------------------------

test('a prefixed message with a malformed envelope never reaches the renderer as raw text', async () => {
	const raw = `${E2EE_MESSAGE_PREFIX}{"v":1,"room":"dm-user-2-user-3936"`;
	const prepared = await prepareIncomingE2eeMessage('dm-user-2-user-3936', message(raw));
	expect(prepared.text).not.toContain('dm-user-2-user-3936"');
	expectFailedCheck(prepared);
	expect(prepared.e2eeError).toBe('envelope_did_not_parse');
});

test('a prefixed message that is not even close to an envelope is a failed check', async () => {
	const prepared = await prepareIncomingE2eeMessage('dm-x', message(`${E2EE_MESSAGE_PREFIX}not-json-at-all`));
	expectFailedCheck(prepared);
});

test('room mismatch is a failed check', async () => {
	expectFailedCheck(await prepareIncomingE2eeMessage(channel, message(await envelopeText({ room: 'dm-other' }))));
});

test('a missing sender identity is a failed check', async () => {
	expectFailedCheck(await prepareIncomingE2eeMessage(channel, message(await envelopeText(), '')));
});

test('a room status that cannot be fetched is a failed check (cause not distinguishable)', async () => {
	roomStatus = () => new Response('{}', { status: 500 });
	expectFailedCheck(await prepareIncomingE2eeMessage(channel, message(await envelopeText())));
});

test('being signed out is a failed check (cause not distinguishable)', async () => {
	token = null;
	expectFailedCheck(await prepareIncomingE2eeMessage(channel, message(await envelopeText())));
});

test('an unknown sender device is a failed check', async () => {
	setStatus({ devices: [] });
	expectFailedCheck(await prepareIncomingE2eeMessage(channel, message(await envelopeText())));
});

test('a sender device whose pinned keys changed is a failed check', async () => {
	store.set(`wabi:e2ee-pin:v1:${REALM}:${SENDER_USER}:${SENDER_DEVICE}`, JSON.stringify({ encryptionPublicKey: 'old', signingPublicKey: 'old' }));
	expectFailedCheck(await prepareIncomingE2eeMessage(channel, message(await envelopeText())));
});

test('a bad message signature is a failed check', async () => {
	expectFailedCheck(await prepareIncomingE2eeMessage(channel, message(await envelopeText({}, otherPair.privateKey))));
});

test('a room-key envelope for this device whose sender device is gone is a failed check', async () => {
	const deviceId = registeredDeviceId;
	setStatus({ keyEnvelopes: [{ recipientUserId: ME, recipientDeviceId: deviceId, senderDeviceId: 'd_gone', ephemeralPublicKey: '', salt: '', iv: '', ciphertext: '', signature: '' }] });
	expectFailedCheck(await prepareIncomingE2eeMessage(channel, message(await envelopeText())));
});

test('a room-key envelope with a bad signature is a failed check', async () => {
	const deviceId = registeredDeviceId;
	setStatus({ keyEnvelopes: [{ recipientUserId: ME, recipientDeviceId: deviceId, senderDeviceId: SENDER_DEVICE, ephemeralPublicKey: senderEncryptionPublic, salt: '', iv: '', ciphertext: '', signature: b64(new Uint8Array(64)) }] });
	expectFailedCheck(await prepareIncomingE2eeMessage(channel, message(await envelopeText())));
});

test('a cached key that cannot open the message is a failed check', async () => {
	await seedRoomKey(1, crypto.getRandomValues(new Uint8Array(32)));
	expectFailedCheck(await prepareIncomingE2eeMessage(channel, message(await envelopeText())));
});

test('a decrypted payload with the wrong shape is a failed check', async () => {
	const roomKey = crypto.getRandomValues(new Uint8Array(32));
	await seedRoomKey(1, roomKey);
	const key = await subtle.importKey('raw', roomKey, { name: 'AES-GCM' }, false, ['encrypt']);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const aad = enc.encode(['wabi-e2ee-payload-v1', channel, '1', 'r1', SENDER_DEVICE].join('|'));
	const ciphertext = b64(new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, enc.encode('{"v":2}'))));
	expectFailedCheck(await prepareIncomingE2eeMessage(channel, message(await envelopeText({ iv: b64(iv) }, signingPair.privateKey, ciphertext))));
});

test('a message this device decrypts carries the local "observed" marker (wire JSON cannot)', async () => {
	const roomKey = crypto.getRandomValues(new Uint8Array(32));
	await seedRoomKey(1, roomKey);
	const key = await subtle.importKey('raw', roomKey, { name: 'AES-GCM' }, false, ['encrypt']);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const aad = enc.encode(['wabi-e2ee-payload-v1', channel, '1', 'r1', SENDER_DEVICE].join('|'));
	const payload = JSON.stringify({ v: 1, text: 'meet at https://example.org/plan', type: 'text', options: {} });
	const ciphertext = b64(new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, enc.encode(payload))));
	const prepared: any = await prepareIncomingE2eeMessage(channel, message(await envelopeText({ iv: b64(iv) }, signingPair.privateKey, ciphertext)));
	expect(prepared.text).toBe('meet at https://example.org/plan');
	expect(prepared.e2eeVerified).toBe(true);
	expect(isE2eeObserved(prepared)).toBe(true);
	expect(isE2eeObserved(JSON.parse(JSON.stringify(prepared)))).toBe(false);
});

// ---- class "no-key": this device has no key for this message ------------------------------

test('no cached key and the room is now on a later epoch is "no key"', async () => {
	setStatus({ epoch: 2 });
	expectNoKey(await prepareIncomingE2eeMessage(channel, message(await envelopeText({ epoch: 1 }))));
});

test('no cached key and no room-key envelope addressed to this device is "no key"', async () => {
	setStatus({ keyEnvelopes: [] });
	expectNoKey(await prepareIncomingE2eeMessage(channel, message(await envelopeText())));
});

test('local keys cleared after a key was cached: the message is "no key", not a failed check', async () => {
	await seedRoomKey(1, crypto.getRandomValues(new Uint8Array(32)));
	store.set(`wabi:e2ee-wrap-secret:v1:${REALM}`, b64(crypto.getRandomValues(new Uint8Array(32))));
	expectNoKey(await prepareIncomingE2eeMessage(channel, message(await envelopeText())));
});

test('a page on plain http can keep no key: that is "no key", and nobody changed the message', async () => {
	const { crypto } = globalThis;
	const put = (value: unknown) => Object.defineProperty(globalThis, 'crypto', { configurable: true, writable: true, value });
	const sealed = message(await envelopeText());
	const fromAStranger = message(await envelopeText({ room: 'dm-never-seen' }));
	put({});
	try {
		expectNoKey(await prepareIncomingE2eeMessage(channel, sealed));
		// Not even the sender's device is known: still nothing that failed.
		expectNoKey(await prepareIncomingE2eeMessage('dm-never-seen', fromAStranger));
	} finally { put(crypto); }
});

// ---- unchanged behaviour -------------------------------------------------------------------

test('a message without the envelope prefix is left untouched', async () => {
	const input = { ...message('hello'), encrypted: true, e2ee: true } as Message;
	expect(await prepareIncomingE2eeMessage('dm-x', input)).toBe(input);
	expect(isE2eeObserved(input)).toBe(false);
});

test('the prepared message keeps the id and clientMessageId it came in with', async () => {
	const input = { ...message(await envelopeText({ room: 'dm-other' })), clientMessageId: 'c-1' } as Message;
	const prepared = await prepareIncomingE2eeMessage(channel, input);
	expect(prepared.id).toBe('m1');
	expect(prepared.clientMessageId).toBe('c-1');
});

test('a conversation full of envelopes asks for the room status once, not once per message', async () => {
	let requests = 0;
	const answer = roomStatus;
	roomStatus = () => { requests += 1; return answer(); };
	const envelopes = await Promise.all(Array.from({ length: 20 }, () => envelopeText()));
	const prepared = await Promise.all(envelopes.map((text) => prepareIncomingE2eeMessage(channel, message(text))));
	expect(requests).toBe(1);
	for (const row of prepared) expect(row.text.startsWith(E2EE_MESSAGE_PREFIX)).toBe(false);
});

test('a device removed from the account registers again under a new identity', async () => {
	const { renameThisE2eeDevice } = await import('./e2ee');
	const original = (globalThis as any).fetch;
	const posted: string[] = [];
	let revoked = '';
	(globalThis as any).fetch = async (url: string, init?: RequestInit) => {
		if (!String(url).includes('/api/e2ee/devices')) return roomStatus();
		const id = JSON.parse(String(init?.body)).deviceId as string;
		posted.push(id);
		return id === revoked
			? new Response(JSON.stringify({ error: 'This device identity was revoked and cannot be silently restored.' }), { status: 409 })
			: new Response('{}', { status: 200 });
	};
	try {
		// another account, so no earlier registration in this file is remembered for it
		token = jwt(77);
		const key = `wabi:e2ee-device:v1:${SERVER}|77`;
		const { ensureE2eeDeviceRegistered } = await import('./e2ee');
		const before = (await ensureE2eeDeviceRegistered()).deviceId;
		expect(JSON.parse(store.get(key)!).deviceId).toBe(before);
		await renameThisE2eeDevice('Laptop');
		revoked = before;
		posted.length = 0;
		await renameThisE2eeDevice('Laptop');
		const after = JSON.parse(store.get(key)!);
		expect(after.deviceId).not.toBe(before);
		expect(after.label).toBe('Laptop');
		expect(posted).toEqual([before, after.deviceId]);
	} finally {
		(globalThis as any).fetch = original;
	}
});

test('a browser that cannot put a time limit on a request (Safari before 16) asks without one', async () => {
	const { timeout } = AbortSignal;
	try {
		(AbortSignal as any).timeout = undefined;
		expect(await getE2eeRoomStatus(channel, false)).toMatchObject({ enabled: true });
	} finally { AbortSignal.timeout = timeout; }
});

const halfway = () => new Response(new ReadableStream({ start(body) { body.enqueue(enc.encode('{"ena')); body.error(new Error('timed out')); } }), { status: 200 });
const noAnswer = (): Response => { throw new TypeError('Failed to fetch'); };
const OF_NO_USE = [halfway, () => new Response('', { status: 200 }), () => new Response('{}', { status: 200 }), () => new Response('{"error":"Too many requests"}', { status: 429 })];
const readable = () => setStatus({ enabled: false, epoch: 0 });
const statusKey = () => `wabi:e2ee-room-status:v1:${REALM}:${channel}`;
const send = () => encryptMessageForChannel(channel, 'hello', 'text');
const attach = () => encryptAttachmentForChannel(channel, new File(['x'], 'x.txt'));

test('an answer that stops halfway is no answer: nobody takes it for "not encrypted", and nothing goes out', async () => {
	for (const answer of OF_NO_USE) {
		roomStatus = answer;
		await expect(getE2eeRoomStatus(channel, false)).rejects.toThrow(E2eeUnansweredError);
		await expect(send()).rejects.toThrow(E2eeUnansweredError);
	}
	expect([...store.keys()].filter((key) => key.includes('room-status'))).toEqual([]);
});

test('only an answer says that something may go out readable, with a connection or without: somebody can have turned encryption on', async () => {
	readable();
	expect([await send(), await attach()]).toEqual([null, null]);
	/** A proxy says that Wabi is not there. That is no answer from Wabi. */
	const nobodyThere = [502, 503, 504, 530].map((status) => () => new Response('<h1>Bad gateway</h1>', { status }));
	// Without one they could not leave now. But it can be back while this is still being asked.
	for (const stands of [false, true]) {
		connected.set(stands);
		try {
			for (const answer of [noAnswer, ...nobodyThere, ...OF_NO_USE]) {
				roomStatus = answer;
				await expect(send()).rejects.toThrow(E2eeUnansweredError);
				await expect(attach()).rejects.toThrow(E2eeUnansweredError);
			}
		} finally { connected.set(true); }
	}
	// An older Wabi wrote such answers down.
	store.set(statusKey(), '{}');
	roomStatus = noAnswer;
	expect(storedE2eeRoomStatus(channel)).toBeNull();
	await expect(send()).rejects.toThrow('Failed to fetch');
});

test('open words that waited go by what the server has said over the connection that stands, and by nothing older', async () => {
	const now = () => [standing(channel), knownReadable(channel)];
	newLine();
	readable();
	expect(now()).toEqual(['unknown', false]);
	await getE2eeRoomStatus(channel);
	expect(now()).toEqual(['readable', true]);
	forgetReadable(channel);
	expect(now()).toEqual(['unknown', false]);
	await getE2eeRoomStatus(channel);
	// Between two connections nobody here hears of anything, and before this account is signed in over the new one neither.
	for (const next of [newLine, () => { newLine(); connected.set(false); }, () => { connected.set(true); socket.set({} as never); }]) {
		next();
		expect(now()).toEqual(['unknown', true]);
	}
	await getE2eeRoomStatus(channel);
	expect(now()).toEqual(['unknown', true]);
	newLine();
	for (const more of [{ pendingDefault: true }, { serverReadableSelected: true }]) {
		setStatus({ enabled: false, epoch: 0, ...more });
		await getE2eeRoomStatus(channel);
		expect(now()).toEqual(['sealed', false]);
	}
	// Encrypted stays encrypted.
	setStatus({});
	await getE2eeRoomStatus(channel);
	newLine();
	expect(now()).toEqual(['sealed', false]);
	token = null;
	expect(now()).toEqual(['unknown', false]);
});

test('what is being asked over the same connection is not asked twice', async () => {
	const answer = roomStatus;
	let questions = 0;
	roomStatus = () => { questions += 1; return answer(); };
	newLine();
	await Promise.all([getE2eeRoomStatus(channel), askStanding(channel)]);
	expect(questions).toBe(1);
	const before = getE2eeRoomStatus(channel);
	newLine();
	await Promise.all([before, askStanding(channel)]);
	expect([questions, standing(channel)]).toEqual([3, 'sealed']);
});

test('a private chat where everybody is ready but nobody has been says so, and one that waits for people says that', async () => {
	const waits = { enabled: false, epoch: 0, pendingDefault: true };
	setStatus({ ...waits, missingUserIds: [] });
	await expect(send()).rejects.toThrow('It starts when this conversation is opened.');
	setStatus({ ...waits, missingUserIds: [9] });
	await expect(send()).rejects.toThrow('Wait for participants');
});

/** The server turns encryption on when `asked` is over; without it the request gets no answer. */
async function whileTurningOn<T>(asked: Promise<unknown> | null, run: () => Promise<T>, after = () => setStatus({})): Promise<T> {
	const original = (globalThis as any).fetch;
	(globalThis as any).fetch = async (url: string, init?: RequestInit) => {
		if (!String(url).endsWith('/enable')) return original(url, init);
		if (!asked) { roomStatus = noAnswer; throw new TypeError('Failed to fetch'); }
		await asked;
		after();
		return new Response('{}');
	};
	try { return await run(); } finally { (globalThis as any).fetch = original; }
}

test('what is sent while encryption is being turned on waits for it, and goes out sealed', async () => {
	readable();
	expect(await send()).toBeNull();
	const [status, second, message, file] = await whileTurningOn(new Promise((over) => setTimeout(over, 30)), () =>
		Promise.all([enableE2eeRoom(channel), enableE2eeRoom(channel), send(), attach()]));
	expect([status.enabled, second.enabled, message?.epoch, file?.metadata.epoch]).toEqual([true, true, 1, 1]);
	expect(message!.wireText.startsWith(E2EE_MESSAGE_PREFIX)).toBe(true);
	expect(message!.wireText).not.toContain('hello');
});

const moment = (ms = 10) => new Promise((over) => setTimeout(over, ms));
/** What `ask` is told is the answer of now, but it arrives only when it is let go. */
async function holdBack(ask: () => unknown): Promise<() => void> {
	const answer = roomStatus;
	const waiting: Array<() => void> = [];
	roomStatus = (() => { const now = answer(); return new Promise((done) => waiting.push(() => done(now))); }) as never;
	ask();
	await moment();
	roomStatus = answer;
	return () => { for (const go of waiting.splice(0)) go(); };
}

test('what had asked just before encryption is being turned on waits for it all the same', async () => {
	readable();
	let going!: Promise<[Awaited<ReturnType<typeof send>>, Awaited<ReturnType<typeof attach>>]>;
	const letGo = await holdBack(() => { going = Promise.all([send(), attach()]); });
	// The old answers are here before the server has turned it on.
	await whileTurningOn(moment().then(letGo).then(() => moment()), () => enableE2eeRoom(channel));
	const [message, file] = await going;
	expect([message?.epoch, file?.metadata.epoch]).toEqual([1, 1]);
});

test('an old "not encrypted" that comes late is not written down again', async () => {
	readable();
	let late!: Promise<unknown>;
	const letGo = await holdBack(() => { late = getE2eeRoomStatus(channel); });
	await whileTurningOn(null, async () => { await expect(enableE2eeRoom(channel)).rejects.toThrow('Failed to fetch'); });
	letGo();
	await expect(late).rejects.toThrow('Failed to fetch');
	expect(storedE2eeRoomStatus(channel)).toBeNull();
	await expect(send()).rejects.toThrow('Failed to fetch');
});

test('an answer that comes late does not replace a later one, unless it is the first to say that the chat is encrypted', async () => {
	let late!: ReturnType<typeof getE2eeRoomStatus>;
	const askFirst = () => holdBack(() => { late = getE2eeRoomStatus(channel, false); });
	let letGo = await askFirst();
	setStatus({ epoch: 2, membershipRevision: 'r2' });
	await getE2eeRoomStatus(channel, false);
	letGo();
	expect([(await late).epoch, storedE2eeRoomStatus(channel)?.epoch]).toEqual([2, 2]);

	channel = `${channel}-next`;
	setStatus({});
	letGo = await askFirst();
	readable();
	await getE2eeRoomStatus(channel, false);
	letGo();
	expect([(await late).enabled, storedE2eeRoomStatus(channel)?.enabled]).toEqual([true, true]);
});

test('an answer for one account is not written down for the next one', async () => {
	let late!: Promise<unknown>;
	const letGo = await holdBack(() => { late = getE2eeRoomStatus(channel); });
	token = jwt(7);
	letGo();
	await expect(late).rejects.toThrow('somebody else');
	expect([...store.keys()].filter((key) => key.includes('room-status'))).toEqual([]);
});

test('somebody else turns it on while an old "not encrypted" is under way: what waits for that goes out sealed', async () => {
	await seedRoomKey(1, crypto.getRandomValues(new Uint8Array(32)));
	readable();
	let going!: ReturnType<typeof send>;
	const letGo = await holdBack(() => { going = send(); });
	forgetReadable(channel);
	setStatus({});
	letGo();
	expect((await going)?.epoch).toBe(1);
	expect(storedE2eeRoomStatus(channel)).toMatchObject({ enabled: true });
});

test('what starts by itself leaves a conversation alone where somebody chose server-readable; the button goes on', async () => {
	const chosen = { enabled: false, epoch: 0, serverReadableSelected: true };
	setStatus(chosen);
	let asked = 0;
	await whileTurningOn(Promise.resolve(), async () => {
		expect(await enableE2eeRoom(channel, [], { byItself: true })).toMatchObject(chosen);
		expect(asked).toBe(0);
		expect((await enableE2eeRoom(channel)).enabled).toBe(true);
	}, () => { asked += 1; setStatus({}); });
	expect(asked).toBe(1);
});

test('the question of an attempt can be overtaken too: it asks again, and no old "not encrypted" stays behind', async () => {
	setStatus({ enabled: false, epoch: 0, serverReadableSelected: true, serverReadableAllowedByMe: true });
	let attempt!: ReturnType<typeof enableE2eeRoom>;
	const letGo = await holdBack(() => { attempt = enableE2eeRoom(channel, [], { byItself: true }); });
	forgetReadable(channel);
	setStatus({});
	letGo();
	expect(await attempt).toMatchObject({ enabled: true });
	expect(storedE2eeRoomStatus(channel)).toMatchObject({ enabled: true });
});

test('once the server has turned it on that stays known, whatever becomes of the next question', async () => {
	readable();
	const status = await whileTurningOn(Promise.resolve(), () => enableE2eeRoom(channel), () => { roomStatus = noAnswer; });
	expect(status).toMatchObject({ enabled: true, epoch: 1, needsRekey: false });
	expect((await send())?.epoch).toBe(1);
});

test('when the answer to turning it on is lost, only the server can say that the conversation is readable', async () => {
	readable();
	expect(await send()).toBeNull();
	await whileTurningOn(null, async () => { await expect(enableE2eeRoom(channel)).rejects.toThrow('Failed to fetch'); });
	await expect(send()).rejects.toThrow('Failed to fetch');
	readable();
	expect(await send()).toBeNull();
});

test('a browser with no room left goes on with what it knows, and never forgets that a conversation is encrypted', async () => {
	await getE2eeRoomStatus(channel, false);
	const { setItem } = localStorage;
	localStorage.setItem = () => { throw new Error('QuotaExceededError'); };
	try {
		setStatus({ epoch: 2 });
		expect(await getE2eeRoomStatus(channel, false)).toMatchObject({ enabled: true, epoch: 2 });
		setStatus({ enabled: false });
		expect(await getE2eeRoomStatus(channel, false)).toMatchObject({ enabled: true, epoch: 2 });
		expect(await getE2eeRoomStatus(`${channel}-readable`, false)).toMatchObject({ enabled: false });
	} finally { localStorage.setItem = setItem; }
});

test('a full browser hears that a readable conversation is encrypted by now, and the old state is not left behind', async () => {
	const { setItem } = localStorage;
	// `room`: how many letters still fit. A server's whole answer does not, the bare fact may.
	for (const room of [0, 300]) {
		channel = `${channel}-${room}`;
		readable();
		expect(await send()).toBeNull();
		localStorage.setItem = (key: string, value: string) => { if (value.length > room) throw new Error('QuotaExceededError'); setItem(key, value); };
		try {
			setStatus({});
			await expect(send()).rejects.toThrow();
			roomStatus = noAnswer;
			await expect(send()).rejects.toThrow();
			expect(storedE2eeRoomStatus(channel)).toMatchObject({ enabled: true, epoch: 1 });
			expect(store.has(statusKey()) ? JSON.parse(store.get(statusKey())!).enabled : null).toBe(room ? true : null);
		} finally { localStorage.setItem = setItem; }
	}
});

test('a full browser believes another tab that the conversation is encrypted by now', async () => {
	const { setItem } = localStorage;
	localStorage.setItem = () => { throw new Error('QuotaExceededError'); };
	try {
		readable();
		expect(await send()).toBeNull();
		store.set(statusKey(), JSON.stringify({ enabled: true, epoch: 1 }));
		roomStatus = noAnswer;
		expect(storedE2eeRoomStatus(channel)).toMatchObject({ enabled: true });
		await expect(send()).rejects.toThrow();
	} finally { localStorage.setItem = setItem; }
});

test('a full browser goes on with a new room key for as long as the page is open', async () => {
	readable();
	await whileTurningOn(Promise.resolve(), () => enableE2eeRoom(channel));
	channel = `${channel}-next`;
	readable();
	const { setItem } = localStorage;
	localStorage.setItem = () => { throw new Error('QuotaExceededError'); };
	try {
		await whileTurningOn(Promise.resolve(), () => enableE2eeRoom(channel));
		expect((await send())?.epoch).toBe(1);
	} finally { localStorage.setItem = setItem; }
});

const { ensureE2eeDeviceRegistered, sealing } = await import('./e2ee');
const start = Date.now();
let minutes = 0;
/**
 * This device with an identity of its own, a room key, and nothing registered in the last half minute.
 * `asked` is what it asks the server for; `later` lets that half minute pass once more.
 */
async function withItsOwnIdentity(run: (mine: Record<string, unknown>, asked: string[], later: () => void) => Promise<void>): Promise<void> {
	const original = (globalThis as any).fetch;
	const asked: string[] = [];
	(globalThis as any).fetch = async (url: string, init?: RequestInit) => {
		asked.push(new URL(String(url)).pathname);
		// Without a line nobody can register either.
		if (roomStatus === noAnswer) return noAnswer();
		return original(url, init);
	};
	const later = () => { minutes += 1; asked.length = 0; setSystemTime(new Date(start + minutes * 60_000)); };
	try {
		later();
		await seedRoomKey(1, crypto.getRandomValues(new Uint8Array(32)));
		await ensureE2eeDeviceRegistered();
		const { deviceId, encryptionPublicKey, signingPublicKey } = JSON.parse(store.get(`wabi:e2ee-device:v1:${REALM}`)!);
		later();
		await run({ ...senderBundle, userId: ME, deviceId, encryptionPublicKey, signingPublicKey }, asked, later);
	} finally {
		(globalThis as any).fetch = original;
		setSystemTime();
	}
}

test('an encrypted conversation takes messages without a line, sealed with the last key, and a listed device is not registered again', async () => {
	await withItsOwnIdentity(async (mine, asked, later) => {
		setStatus({ devices: [senderBundle, mine] });
		expect((await send())?.epoch).toBe(1);
		expect(asked).toEqual([`/api/e2ee/channels/${channel}`]);
		later();
		roomStatus = noAnswer;
		const sealed = await send();
		expect(sealed).toMatchObject({ epoch: 1, membershipRevision: 'r1' });
		expect(sealed!.wireText).not.toContain('hello');
		expect(asked).toEqual([`/api/e2ee/channels/${channel}`]);
	});
});

test('a device that is not listed, has other keys there, or was removed registers first, and without a line it seals nothing', async () => {
	await withItsOwnIdentity(async (mine, asked, later) => {
		for (const listed of [[], [{ ...mine, signingPublicKey: senderSigningPublic }], [{ ...mine, revokedAt: '2026-12-01T00:00:00Z' }]]) {
			setStatus({ devices: [senderBundle, ...listed] });
			await send();
			expect(asked).toContain('/api/e2ee/devices');
			later();
			roomStatus = noAnswer;
			await expect(send()).rejects.toThrow('Failed to fetch');
			later();
		}
	});
});

test('without a connection an encrypted conversation is sealed at once, and nothing is asked', async () => {
	await withItsOwnIdentity(async (mine, asked, later) => {
		setStatus({ devices: [senderBundle, mine] });
		await send();
		later();
		roomStatus = (() => new Promise(() => {})) as never;
		connected.set(false);
		try {
			expect((await send())?.epoch).toBe(1);
			expect(asked).toEqual([]);
			// Nobody here knows whether this one is encrypted, so its words wait for the answer.
			channel = `${channel}-next`;
			let sent: unknown = 'nothing yet';
			void send().then((result) => { sent = result; });
			await moment(30);
			expect(sent).toBe('nothing yet');
		} finally { connected.set(true); }
	});
});

test('without a connection, words for a conversation known to be readable wait here at once where they can, and nothing is asked', async () => {
	readable();
	await send();
	let questions = 0;
	roomStatus = () => { questions += 1; return noAnswer(); };
	connected.set(false);
	try { await expect(encryptMessageForChannel(channel, 'hello', 'text', {}, true)).rejects.toThrow(E2eeUnansweredError); }
	finally { connected.set(true); }
	expect(questions).toBe(0);
});

test('a line that stands but gives no answer: an encrypted conversation waits a moment, one that may be readable waits for the answer', async () => {
	const { patience } = sealing;
	sealing.patience = 5;
	try {
		await withItsOwnIdentity(async (mine) => {
			setStatus({ devices: [senderBundle, mine] });
			await send();
			roomStatus = (() => new Promise(() => {})) as never;
			expect((await send())?.epoch).toBe(1);
		});
		channel = `${channel}-next`;
		readable();
		let sent: unknown = 'nothing yet';
		const letGo = await holdBack(() => { void send().then((result) => { sent = result; }); });
		await moment(30);
		expect(sent).toBe('nothing yet');
		letGo();
		await moment();
		expect(sent).toBeNull();
		// Words that can wait on this device do not hold up whoever wrote them.
		roomStatus = (() => new Promise(() => {})) as never;
		await expect(encryptMessageForChannel(channel, 'hello', 'text', {}, true)).rejects.toThrow(E2eeUnansweredError);
	} finally { sealing.patience = patience; }
});

// ---- files ---------------------------------------------------------------------------------

test('a file with nothing in it opens as an empty file; a missing or impossible size is still refused', async () => {
	await seedRoomKey(1, crypto.getRandomValues(new Uint8Array(32)));
	const sent = (await encryptAttachmentForChannel(channel, new File([], 'empty.zip', { type: 'application/zip' })))!;
	expect(sent.metadata.originalSize).toBe(0);
	const opened = await decryptAttachmentBlob(channel, sent.file, sent.metadata);
	expect([opened.size, opened.type]).toEqual([0, 'application/zip']);
	for (const originalSize of [undefined, null, -1, 1.5, Number.NaN]) {
		await expect(decryptAttachmentBlob(channel, sent.file, { ...sent.metadata, originalSize } as any)).rejects.toThrow('incomplete');
	}
	// No part of it can be checked, so an empty file has to arrive empty.
	await expect(decryptAttachmentBlob(channel, new Blob(['something']), sent.metadata)).rejects.toThrow('incomplete');
});

test('a file that was encrypted for a try before is given back as it is, until the conversation has another key', async () => {
	await seedRoomKey(1, crypto.getRandomValues(new Uint8Array(32)));
	const menu = new File(['soup'], 'menu.txt', { type: 'text/plain' });
	const first = (await encryptAttachmentForChannel(channel, menu))!;
	expect(await encryptAttachmentForChannel(channel, menu, first)).toBe(first);
	await seedRoomKey(2, crypto.getRandomValues(new Uint8Array(32)));
	setStatus({ epoch: 2 });
	const next = (await encryptAttachmentForChannel(channel, menu, first))!;
	expect([first, next].map(({ metadata }) => metadata.epoch)).toEqual([1, 2]);
	expect(await (await decryptAttachmentBlob(channel, next.file, next.metadata)).text()).toBe('soup');
});

test('a file opens with its own bytes only: one changed byte is refused', async () => {
	await seedRoomKey(1, crypto.getRandomValues(new Uint8Array(32)));
	const sent = (await encryptAttachmentForChannel(channel, new File(['soup'], 'menu.txt', { type: 'text/plain' })))!;
	expect(await (await decryptAttachmentBlob(channel, sent.file, sent.metadata)).text()).toBe('soup');
	const changed = new Uint8Array(await sent.file.arrayBuffer());
	changed[0] ^= 1;
	await expect(decryptAttachmentBlob(channel, new Blob([changed]), sent.metadata)).rejects.toThrow();
});

// ---- calls ---------------------------------------------------------------------------------

test('a call gets this device as the chats know it, and signs under a name of its own', async () => {
	const { callDevice, signDirectLinkPayload } = await import('./e2ee');
	const me = (await callDevice())!, stored = JSON.parse(store.get(`wabi:e2ee-device:v1:${REALM}`)!);
	expect(me.device).toEqual({ id: stored.deviceId, enc: stored.encryptionPublicKey, sign: stored.signingPublicKey });
	// A signature counts for a call and for nothing else that this device signs.
	expect(await me.verify(me.device.sign, 'hello', await me.sign('hello'))).toBe(true);
	expect(await me.verify(me.device.sign, 'hallo', await me.sign('hello'))).toBe(false);
	expect(await me.verify(me.device.sign, 'hello', await signDirectLinkPayload('hello'))).toBe(false);
	expect(await me.verify('no key', 'hello', 'no signature')).toBe(false);
	expect(me.takesNew()).toBe(true);
	// Somebody else signs in: what is written down about others belongs to the one before.
	token = jwt(ME + 1);
	const one = { id: SENDER_DEVICE, enc: senderEncryptionPublic, sign: senderSigningPublic };
	expect(() => me.knows(`user-${SENDER_USER}`, one)).toThrow();
	await expect(me.keep(`user-${SENDER_USER}`, one)).rejects.toThrow();
	token = null;
	await expect(callDevice()).rejects.toThrow();
});

test('a call learns from the chats which devices there are, and the chats learn nothing from a call', async () => {
	const { callDevice, verifyDirectLinkPayload } = await import('./e2ee');
	const me = (await callDevice())!, them = `user-${SENDER_USER}`, pins = () => [...store.keys()].filter((key) => key.startsWith('wabi:e2ee-pin:'));
	const real = { id: SENDER_DEVICE, enc: senderEncryptionPublic, sign: senderSigningPublic }, madeUp = { ...real, enc: me.device.enc, sign: me.device.sign };
	// Their app says in a call that a device of theirs, which no chat has met yet, has these keys.
	expect(me.knows(them, madeUp)).toBe('no');
	await me.keep(them, madeUp);
	expect([me.knows(them, madeUp), me.knows(them, real), me.knows('user-9', madeUp)]).toEqual(['yes', 'changed', 'no']);
	expect(pins()).toEqual([]);
	expect(await verifyDirectLinkPayload(SENDER_USER, SENDER_DEVICE, 'x', await me.sign('x'))).toBe('unknown-device');
	// A chat meets the real one. From then on a call believes the chat.
	await prepareIncomingE2eeMessage(channel, message(await envelopeText()));
	expect(pins().length).toBe(1);
	expect([me.knows(them, real), me.knows(them, madeUp)]).toEqual(['yes', 'changed']);
});

// ---- somebody else signs in while something for the first account is under way -----------------

const OTHER = 901;
let person = 900;
/** What an account has on this device, without the word about the places. */
const kept = (sub: number): string[] => [...store.keys()].filter((key) => key.includes(`|${sub}`)).sort();
/**
 * `begin` runs for a person of its own until `held` is asked for, then `OTHER` signs in, and only then it goes on.
 * Gives back what became of it.
 */
async function whileSomebodyElseSignsIn(me: number, held: { on: object; name: string; when?: (...args: any[]) => boolean }, begin: () => Promise<unknown>): Promise<unknown> {
	const on = held.on as Record<string, (...args: any[]) => unknown>, real = on[held.name];
	let reached!: () => void, go!: () => void, waits = true;
	const there = new Promise<void>((done) => { reached = done; }), gone = new Promise<void>((done) => { go = done; });
	on[held.name] = async function (...args: unknown[]) {
		if (waits && (held.when?.(...args) ?? true)) { waits = false; const answer = await real.apply(this, args); reached(); await gone; return answer; }
		return real.apply(this, args);
	};
	try {
		token = jwt(me);
		const over = begin().catch((error) => error);
		await Promise.race([there, over.then((what) => { throw new Error(`it never waited: ${what}`); })]);
		token = jwt(OTHER);
		go();
		return await over;
	} finally { on[held.name] = real; }
}
/** The identity of an account opens with what is on this device: it signs, and the signature fits its own public key. */
async function opens(sub: number): Promise<boolean> {
	token = jwt(sub);
	const { directLinkLocalDevice, signDirectLinkPayload } = await import('./e2ee');
	const mine = JSON.parse(store.get(`wabi:e2ee-device:v1:${SERVER}|${sub}`)!);
	expect((await directLinkLocalDevice())?.deviceId).toBe(mine.deviceId);
	const key = await subtle.importKey('raw', Buffer.from(mine.signingPublicKey, 'base64'), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
	return subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, Buffer.from(await signDirectLinkPayload('x'), 'base64'), enc.encode('wabi-direct-link-v1|x'));
}
/** `sub` has a device of its own and sits in an encrypted conversation with the sender; the sealed key of it is addressed to it. */
async function inAConversation(sub: number): Promise<void> {
	token = jwt(sub);
	await ensureE2eeDeviceRegistered();
	const { deviceId, encryptionPublicKey, signingPublicKey } = JSON.parse(store.get(`wabi:e2ee-device:v1:${SERVER}|${sub}`)!);
	const mine = { ...senderBundle, userId: sub, deviceId, encryptionPublicKey, signingPublicKey };
	const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
	const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
	const bits = await subtle.deriveBits({ name: 'ECDH', public: await subtle.importKey('raw', Buffer.from(encryptionPublicKey, 'base64'), { name: 'ECDH', namedCurve: 'P-256' }, false, []) }, pair.privateKey, 256);
	const wrap = await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode(`wabi-room-key-v1|${channel}|1|r1|${deviceId}`) }, await subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']), { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
	const ciphertext = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, wrap, crypto.getRandomValues(new Uint8Array(32))));
	const sealed = { recipientUserId: sub, recipientDeviceId: deviceId, ephemeralPublicKey: b64(new Uint8Array(await subtle.exportKey('raw', pair.publicKey))), salt: b64(salt), iv: b64(iv), ciphertext: b64(ciphertext), senderDeviceId: SENDER_DEVICE };
	const canonical = ['wabi-room-key-v1', channel, '1', 'r1', String(sub), deviceId, sealed.ephemeralPublicKey, sealed.salt, sealed.iv, sealed.ciphertext, SENDER_DEVICE].join('|');
	const signature = b64(new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signingPair.privateKey, enc.encode(canonical))));
	setStatus({ devices: [senderBundle, mine], keyEnvelopes: [{ ...sealed, signature }] });
}
const roomKeyOf = (sub: number) => `wabi:e2ee-room-key:v1:${SERVER}|${sub}:${channel}:1`;
const pinOf = (sub: number) => `wabi:e2ee-pin:v1:${SERVER}|${sub}:${SENDER_USER}:${SENDER_DEVICE}`;
const somebodyElse = expect.objectContaining({ name: 'E2eeElsewhereError' });

test('somebody else signs in while the identity of this device is made: nothing is written, and the first one gets a good one later', async () => {
	const me = person += 10;
	// Once at the making of the keys, once at the sealing of them.
	for (const held of [{ on: subtle, name: 'generateKey' }, { on: subtle, name: 'encrypt' }]) {
		expect(await whileSomebodyElseSignsIn(me, held, () => ensureE2eeDeviceRegistered())).toEqual(somebodyElse);
		expect([kept(OTHER), store.has(`wabi:e2ee-device:v1:${SERVER}|${me}`)]).toEqual([[], false]);
	}
	token = jwt(me);
	await ensureE2eeDeviceRegistered();
	expect(await opens(me)).toBe(true);
});

test('somebody else signs in while the room status is on its way: no pin lands with either of them', async () => {
	const me = person += 10;
	await inAConversation(me);
	const text = await envelopeText();
	expect(await whileSomebodyElseSignsIn(me, { on: globalThis, name: 'fetch', when: (url) => String(url).includes('/channels/') }, () => prepareIncomingE2eeMessage(channel, message(text)))).toEqual(somebodyElse);
	expect([kept(OTHER), store.has(pinOf(me)), await opens(me)]).toEqual([[], false, true]);
});

test('somebody else signs in between two pins: the second one is not written', async () => {
	const me = person += 10;
	await inAConversation(me);
	// Turning it on pins everybody in the list. The own identity is read out between that and the sealing for them.
	setStatus({ enabled: false, epoch: 0, devices: [senderBundle, { ...senderBundle, deviceId: 'd_second' }] });
	const { setItem } = localStorage;
	localStorage.setItem = (key: string, value: string) => { setItem(key, value); if (key === pinOf(me)) token = jwt(OTHER); };
	token = jwt(me);
	try { expect(await enableE2eeRoom(channel).catch((error) => error)).toEqual(somebodyElse); } finally { localStorage.setItem = setItem; }
	expect([kept(OTHER), store.has(pinOf(me)), store.has(pinOf(me).replace(SENDER_DEVICE, 'd_second')), await opens(me)]).toEqual([[], true, false, true]);
});

test('somebody else signs in while the room key is being sealed for this device: it is not written, and the first one gets it again', async () => {
	const me = person += 10;
	await inAConversation(me);
	expect(await whileSomebodyElseSignsIn(me, { on: subtle, name: 'encrypt' }, () => send())).toEqual(somebodyElse);
	expect([kept(OTHER), store.has(roomKeyOf(me)), await opens(me)]).toEqual([[], false, true]);
	expect((await send())?.epoch).toBe(1);
	// Written down with the secret of its own account: it opens without the server.
	setStatus({ keyEnvelopes: [] });
	expect([store.has(roomKeyOf(me)), (await send())?.epoch]).toEqual([true, 1]);
});

test('somebody else signs in while this device starts over with a new identity: whoever asked gets none, and it is still the first one\'s', async () => {
	const me = person += 10;
	token = jwt(me);
	const original = (globalThis as any).fetch;
	let posts = 0;
	(globalThis as any).fetch = async (url: string, init?: RequestInit) => {
		if (!String(url).includes('/api/e2ee/devices')) return original(url, init);
		posts += 1;
		return posts === 1 ? new Response('{}', { status: 409 }) : new Response('{}', { status: 200 });
	};
	try {
		expect(await whileSomebodyElseSignsIn(me, { on: globalThis, name: 'fetch', when: () => posts === 1 }, () => ensureE2eeDeviceRegistered())).toEqual(somebodyElse);
		expect([posts, kept(OTHER), await opens(me)]).toEqual([2, [], true]);
	} finally { (globalThis as any).fetch = original; }
});

test('a message sealed for the first account is not given to whoever is signed in by then', async () => {
	const me = person += 10;
	await inAConversation(me);
	await send();
	expect(await whileSomebodyElseSignsIn(me, { on: subtle, name: 'sign' }, () => send())).toEqual(somebodyElse);
	expect(kept(OTHER)).toEqual([]);
});

test('somebody else signs in while the new identity is being made: the one from before stays where it is', async () => {
	const me = person += 10;
	token = jwt(me);
	await ensureE2eeDeviceRegistered();
	const { renameThisE2eeDevice } = await import('./e2ee');
	await renameThisE2eeDevice('Laptop');
	const before = store.get(`wabi:e2ee-device:v1:${SERVER}|${me}`);
	const original = (globalThis as any).fetch;
	(globalThis as any).fetch = async () => new Response('{}', { status: 409 });
	try { expect(await whileSomebodyElseSignsIn(me, { on: subtle, name: 'generateKey' }, () => renameThisE2eeDevice('Laptop'))).toEqual(somebodyElse); } finally { (globalThis as any).fetch = original; }
	expect([store.get(`wabi:e2ee-device:v1:${SERVER}|${me}`), kept(OTHER)]).toEqual([before, []]);
});

test('somebody else signs in while the keys for everybody are sealed: encryption is not turned on in their name', async () => {
	const me = person += 10;
	await inAConversation(me);
	setStatus({ enabled: false, epoch: 0, devices: [senderBundle] });
	const original = (globalThis as any).fetch;
	const posted: string[] = [];
	(globalThis as any).fetch = async (url: string, init?: RequestInit) => { if (init?.method === 'POST') posted.push(new URL(String(url)).pathname); return original(url, init); };
	try { expect(await whileSomebodyElseSignsIn(me, { on: subtle, name: 'sign' }, () => enableE2eeRoom(channel))).toEqual(somebodyElse); } finally { (globalThis as any).fetch = original; }
	expect([posted, kept(OTHER)]).toEqual([[], []]);
});

test('a request that has to be asked again after a renewal does not go out for whoever is signed in by then', async () => {
	const me = person += 10;
	token = jwt(me);
	let requests = 0;
	const original = (globalThis as any).fetch;
	(globalThis as any).fetch = async () => { requests += 1; return new Response('{}', { status: 401 }); };
	refresh = async () => { token = jwt(OTHER); return true; };
	try { await expect(getE2eeRoomStatus(channel)).rejects.toThrow('somebody else'); } finally { (globalThis as any).fetch = original; refresh = async () => false; }
	expect(requests).toBe(1);
});

test('a file sealed for the first account is not given to whoever is signed in by then', async () => {
	const me = person += 10;
	await inAConversation(me);
	await send();
	expect(await whileSomebodyElseSignsIn(me, { on: subtle, name: 'encrypt' }, () => attach())).toEqual(somebodyElse);
});

// `room`: how many letters still fit, once with this device's own line in the list and once only the bare fact.
for (const [room, sends] of [[900, true], [300, false]] as const) test(`a full browser, loaded again without a line, still holds the key of a conversation, and ${sends ? 'seals with it' : 'sends nothing where its own line did not fit'}`, async () => {
	await withItsOwnIdentity(async (mine) => {
		const { setItem } = localStorage;
		const others = Array.from({ length: 8 }, (_, n) => ({ ...senderBundle, deviceId: `d_other_${n}` }));
		localStorage.setItem = (key: string, value: string) => { if (value.length > room) throw new Error('QuotaExceededError'); setItem(key, value); };
		try {
			setStatus({ devices: [mine, ...others] });
			await getE2eeRoomStatus(channel, false);
			expect(JSON.parse(store.get(statusKey())!).devices.map(({ deviceId }: { deviceId: string }) => deviceId)).toEqual(sends ? [mine.deviceId] : []);
			roomStatus = noAnswer;
			// The page is loaded again: only what was written down is left.
			const again: typeof import('./e2ee') = await import(`./e2ee?again=${room}`);
			const known = again.storedE2eeRoomStatus(channel)!;
			expect([known.enabled, again.hasRoomKey(channel, known)]).toEqual([true, true]);
			// The key of another time, and of another conversation, is none.
			expect([again.hasRoomKey(channel, { ...known, epoch: 2 }), again.hasRoomKey(`${channel}-other`, known)]).toEqual([false, false]);
			const sealed = again.encryptMessageForChannel(channel, 'hello', 'text');
			if (sends) expect((await sealed)?.epoch).toBe(1);
			else await expect(sealed).rejects.toThrow('Failed to fetch');
		} finally { localStorage.setItem = setItem; }
	});
});
