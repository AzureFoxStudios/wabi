/**
 * A server can lose what it knew about an encrypted conversation, or be put back to an earlier day. Played through with
 * real keys, several devices, and a made-up server that goes by the rules of the real one (wabi-server, api/e2ee.rs).
 */
import { afterAll, beforeEach, expect, mock, setSystemTime, test } from 'bun:test';
import type { Message } from '$lib/socket-types';

const CHANNEL = 'dm-user-2-user-3';
const ANNA = 2;
const BEN = 3;
const AN_AI = 9;

type Device = { userId: number; deviceId: string; label: string; encryptionPublicKey: string; signingPublicKey: string; createdAt: string; lastSeenAt: string; revokedAt: null };
type SealedKey = { recipientUserId: number; recipientDeviceId: string };
type Known = { devices: Device[]; room: { epoch: number; keys: SealedKey[] } | null; chose: 'pending' | 'readable' | null };
/** What the server knows, and what is the same in a whole test. */
let server: Known;
let ais: number[] = [];
let freeEpochs = true;
/** What gets in the way of a request, if anything. */
let between: (path: string) => unknown = () => null;
/** Every change somebody asked for, and every word that went out. */
let changes: string[] = [];
let wentOut = '';

const pairs = (list: Array<[number, string]>): string => list.map(String).sort().join(' ');
const listed = () => pairs(server.devices.map(({ userId, deviceId }) => [userId, deviceId]));
const served = (keys: SealedKey[]) => pairs(keys.map(({ recipientUserId, recipientDeviceId }) => [recipientUserId, recipientDeviceId]));
const waitedFor = () => [ANNA, BEN].filter((id) => !server.devices.some(({ userId }) => userId === id));

function statusFor(user: number) {
	const { room, chose, devices } = server;
	return {
		enabled: Boolean(room), pendingDefault: !room && chose === 'pending', serverReadableSelected: !room && chose === 'readable', serverReadableAllowedByMe: false,
		epoch: room?.epoch ?? 0, ...(freeEpochs ? { freeEpochs } : {}), membershipRevision: 'r1', currentMembershipRevision: 'r1',
		needsRekey: Boolean(room && served(room.keys) !== listed()), devices, missingUserIds: [...waitedFor(), ...(room ? [] : ais)], aiAccountUserIds: ais,
		keyEnvelopes: room?.keys.filter(({ recipientUserId }) => recipientUserId === user) ?? [], downgradeAllowed: false
	};
}

/** `set_room` */
function setRoom(input: { senderDeviceId: string; epoch: number; basedOnEpoch?: number; byItself?: boolean; envelopes: SealedKey[]; withoutAiAccountUserIds?: number[] }, rekey: boolean): Response {
	const refused = (status: number, error: string) => Response.json({ error }, { status });
	if (waitedFor().length || (!rekey && String(input.withoutAiAccountUserIds ?? []) !== String(ais))) return refused(409, 'Every participant needs an E2EE device');
	if (!server.devices.some(({ deviceId }) => deviceId === input.senderDeviceId)) return refused(403, 'The sender E2EE device is not registered');
	if (served(input.envelopes) !== listed()) return refused(409, 'Room keys must be wrapped to every active participant device');
	if (Boolean(server.room) !== rekey) return refused(409, rekey ? 'E2EE is not enabled for this conversation yet' : 'This conversation is already E2EE');
	if (!rekey && input.byItself && server.chose === 'readable') return refused(409, 'A participant chose server-readable messages here');
	const last = server.room?.epoch ?? 0;
	if ((input.basedOnEpoch ?? input.epoch - 1) !== last) return refused(409, `The last E2EE epoch here is ${last}`);
	if (input.epoch <= last || input.epoch > Math.max(0xffffffff, last + 0x10000)) return refused(400, 'The next E2EE epoch must be higher');
	server.room = { epoch: input.epoch, keys: input.envelopes };
	return Response.json({});
}

let store = new Map<string, string>();
Object.assign(globalThis, { localStorage: {
	getItem: (key: string) => store.get(key) ?? null,
	setItem: (key: string, value: string) => { store.set(key, value); },
	removeItem: (key: string) => { store.delete(key); }
} });
let person = ANNA;
globalThis.fetch = (async (url: string, init?: RequestInit) => {
	const path = new URL(url).pathname.replace(`/api/e2ee/channels/${CHANNEL}`, '').replace('/api/e2ee', '');
	const user = person;
	const way = await between(path || 'status');
	if (way instanceof Response) return way;
	const body = init?.body ? JSON.parse(String(init.body)) : null;
	wentOut += init?.body ?? '';
	if (path === '/devices') {
		if (!server.devices.some(({ deviceId }) => deviceId === body.deviceId)) server.devices.push({ ...body, userId: user, createdAt: '', lastSeenAt: '', revokedAt: null });
		return Response.json({});
	}
	if (!path) return Response.json(statusFor(user));
	changes.push(path.slice(1));
	return setRoom(body, path === '/rekey');
}) as typeof fetch;

const token = (sub: number) => `e30.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.sig`;
mock.module('$app/environment', () => ({ browser: true }));
mock.module('$lib/authSession', () => ({ keyOfAccount: () => null, onAuthSessionCleared: () => () => {}, getAuthToken: () => token(person) }));
mock.module('$lib/api/authRefresh', () => ({ tryRefresh: async () => false }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => 'https://wabi.test' }));
const { connected, socket } = await import('./socketConnectionState');
const { noteKnowsRepeats } = await import('./messageDelivery');
const { setDmAutoUpdateKeys } = await import('./dm/dmSendPreferences');
/** A new connection, and the account is signed in over it. */
function newLine(): void { const sock = {}; noteKnowsRepeats(sock, undefined); socket.set(sock as never); connected.set(true); }

/** A browser or app of somebody: what it keeps, and the Wabi that is open in it. */
type Browser = { user: number; store: Map<string, string>; wabi: typeof import('./e2ee') };
let starts = 0;
const open = async (user: number, kept = new Map<string, string>()): Promise<Browser> => ({ user, store: kept, wabi: await import(`./e2ee?start=${++starts}`) });
/** One after the other: only one of them does something at a time. */
function at(browser: Browser): Browser['wabi'] { store = browser.store; person = browser.user; return browser.wabi; }

let clock = 0;
function later(seconds = 60): void { setSystemTime(new Date(clock += seconds * 1000)); }
afterAll(() => { setSystemTime(); });
beforeEach(() => {
	clock = Date.UTC(2027, 0, 2, 12);
	later(0);
	server = { devices: [], room: null, chose: null };
	[ais, freeEpochs, between, changes, wentOut] = [[], true, () => null, [], ''];
	setDmAutoUpdateKeys(true);
	newLine();
});

const signsIn = (browser: Browser) => at(browser).ensureE2eeDeviceRegistered();
async function writes(browser: Browser, words: string): Promise<Message> {
	const sealed = await at(browser).encryptMessageForChannel(CHANNEL, words, 'text');
	if (!sealed) throw new Error(`"${words}" would have gone out readable.`);
	wentOut += sealed.wireText;
	expect(wentOut).not.toContain(words);
	// `validate_outbound_message`
	const { epoch, senderDeviceId } = JSON.parse(sealed.wireText.slice(at(browser).E2EE_MESSAGE_PREFIX.length));
	if (epoch !== server.room?.epoch || served(server.room!.keys) !== listed() || !server.devices.some(({ deviceId }) => deviceId === senderDeviceId)) throw new Error('The server refused it.');
	return { id: words, text: sealed.wireText, userId: `user-${browser.user}`, user: 'x', timestamp: 0 } as unknown as Message;
}
const reads = async (browser: Browser, message: Message): Promise<string | undefined> => (await at(browser).prepareIncomingE2eeMessage(CHANNEL, message)).text;
async function everybodyReads(browsers: Browser[], messages: Message[]): Promise<void> {
	for (const browser of browsers) for (const message of messages) expect([browser.user, await reads(browser, message)]).toEqual([browser.user, String(message.id)]);
}

/** Anna and Ben have been writing for a while. */
async function anEncryptedChat() {
	const [anna, ben] = [await open(ANNA), await open(BEN)];
	await signsIn(anna);
	await signsIn(ben);
	await at(anna).enableE2eeRoom(CHANNEL, ais);
	const before = await writes(anna, 'from before');
	await everybodyReads([anna, ben], [before]);
	later();
	changes = [];
	return { anna, ben, before };
}
function forgets(chose: Known['chose'] = null): void { server = { devices: [], room: null, chose }; later(); }

for (const chose of [null, 'pending'] as const) {
	test(`the server has forgotten the chat (${chose ?? 'not encrypted'}): it goes on by itself once everybody is there again, and the old messages stay open`, async () => {
		const { anna, ben, before } = await anEncryptedChat();
		const old = server.room!.epoch;
		forgets(chose);
		await expect(writes(anna, 'too early')).rejects.toThrow('Every participant must open');
		await signsIn(ben);
		const after = await writes(anna, 'from afterwards');
		const answer = await writes(ben, 'an answer');
		expect(changes).toEqual(['enable']);
		expect(server.room!.epoch).toBeGreaterThan(old);
		await everybodyReads([anna, ben, await open(ANNA, anna.store), await open(BEN, ben.store)], [before, after, answer]);
		expect([...anna.store.values(), ...ben.store.values()].join()).not.toContain('startsAgain');
	});
}

test('somebody has chosen server-readable since: nothing starts for a message or a file, and the button does it', async () => {
	const { anna, ben, before } = await anEncryptedChat();
	forgets('readable');
	await signsIn(ben);
	const file = new File(['words'], 'x.txt');
	await expect(writes(anna, 'not yet')).rejects.toThrow('only a person starts it');
	await expect(at(anna).encryptAttachmentForChannel(CHANNEL, file)).rejects.toThrow('only a person starts it');
	expect((await at(anna).getE2eeRoomStatus(CHANNEL)).startsAgain).toBe('asked');
	expect(changes).toEqual([]);
	await at(anna).rekeyE2eeRoom(CHANNEL, true);
	expect(changes).toEqual(['enable']);
	await everybodyReads([anna, ben], [before, await writes(anna, 'now it does')]);
	expect((await at(ben).encryptAttachmentForChannel(CHANNEL, file))?.metadata.epoch).toBe(server.room!.epoch);
});

test('somebody chooses server-readable while a device makes the new key: that goes before what starts by itself, not before the button', async () => {
	const { anna, ben } = await anEncryptedChat();
	forgets();
	const phone = await open(BEN);
	for (const browser of [anna, ben, phone]) await signsIn(browser);
	between = (path) => { if (path === '/enable') server.chose = 'readable'; };
	await expect(writes(anna, 'not yet')).rejects.toThrow('only a person starts it');
	server.chose = null;
	await expect(at(phone).enableE2eeRoom(CHANNEL, [], { byItself: true })).rejects.toThrow('chose server-readable');
	expect(changes).toEqual(['enable', 'enable']);
	expect(server.room).toBeNull();
	server.chose = null;
	await at(anna).rekeyE2eeRoom(CHANNEL, true);
	await everybodyReads([anna, ben, phone], [await writes(ben, 'a person did it')]);
});

test('a device that nobody knows gets a key there only the way it does in any key update', async () => {
	const { anna, ben } = await anEncryptedChat();
	forgets();
	await signsIn(anna);
	await signsIn(ben);
	await signsIn(await open(BEN));
	later();
	setDmAutoUpdateKeys(false);
	await expect(writes(anna, 'who is that')).rejects.toBeInstanceOf(anna.wabi.E2eeTrustError);
	// Turning encryption on accepts every device. That is for conversations that never had it.
	expect(await at(anna).enableE2eeRoom(CHANNEL)).toMatchObject({ enabled: true, needsRekey: true, startsAgain: 'itself' });
	expect(changes).toEqual([]);
	setDmAutoUpdateKeys(true);
	await everybodyReads([anna, ben], [await writes(anna, 'all right')]);
});

test('without an answer of the server itself nothing starts, and an older server is left alone', async () => {
	const { anna, ben } = await anEncryptedChat();
	forgets();
	await signsIn(ben);
	expect((await at(anna).getE2eeRoomStatus(CHANNEL)).startsAgain).toBe('itself');
	for (const way of [() => { throw new TypeError('Failed to fetch'); }, () => new Response('<html>', { status: 502 }), () => Response.json({})]) {
		between = (path) => path === 'status' ? way() : null;
		await expect(at(anna).rekeyE2eeRoom(CHANNEL, true)).rejects.toThrow();
		// What it remembers is the conversation as it was, and the message is sealed with that.
		await expect(writes(anna, 'with the old key')).rejects.toThrow('The server refused it.');
	}
	between = () => null;
	freeEpochs = false;
	await expect(writes(anna, 'with the old key')).rejects.toThrow('The server refused it.');
	expect((await at(anna).getE2eeRoomStatus(CHANNEL)).startsAgain).toBeUndefined();
	expect(changes).toEqual([]);
});

test('no key ever gets the number of another one: the server is put back to a day in between, and a clock is wrong', async () => {
	const { anna, ben, before } = await anEncryptedChat();
	const copy = structuredClone(server);
	const phone = await open(BEN);
	await signsIn(phone);
	later();
	const lost = await writes(anna, 'not in the copy');
	await everybodyReads([anna, ben, phone], [lost]);
	const taken = [copy.room!.epoch, server.room!.epoch];
	server = copy;
	later();
	await signsIn(phone);
	const after = await writes(ben, 'after the copy');
	expect(taken).not.toContain(server.room!.epoch);
	await everybodyReads([anna, ben], [before, lost, after]);
	await everybodyReads([phone], [lost, after]);

	// 1970: the last number is far ahead of that clock. The server is put back to this same day again and again, and "one more" is not free any more then.
	setSystemTime(new Date(5000));
	await signsIn(await open(ANNA));
	const day = structuredClone(server);
	await everybodyReads([ben, phone], [await writes(anna, 'with a wrong clock')]);
	const numbers = new Set([server.room!.epoch]);
	for (let time = 0; time < 3; time += 1) {
		server = structuredClone(day);
		await writes(anna, `and again ${time}`);
		numbers.add(server.room!.epoch);
	}
	expect(numbers.size).toBeGreaterThan(1);
	expect(Math.min(...numbers)).toBeGreaterThan(day.room!.epoch);

	// The year 2200, and then the server loses everything once more: the next number still is one it takes.
	clock = Date.UTC(2200, 0, 1);
	later(0);
	await signsIn(await open(ANNA));
	await writes(anna, 'from far away');
	const far = server.room!.epoch;
	forgets();
	await signsIn(ben);
	await everybodyReads([anna, ben], [await writes(anna, 'and on')]);
	expect(server.room!.epoch).toBe(far + 1);
});

test('the server loses it just after a device signed in: that one signs in again at the next step, not half a minute later', async () => {
	const { anna, ben, before } = await anEncryptedChat();
	for (const browser of [anna, ben]) await signsIn(browser);
	server = { devices: [], room: null, chose: null };
	for (const browser of [anna, ben]) {
		expect((await at(browser).getE2eeRoomStatus(CHANNEL)).missingUserIds).toContain(browser.user);
		await signsIn(browser);
	}
	await everybodyReads([anna, ben], [before, await writes(anna, 'at once')]);

	// Each account has another device there again already, so nobody is missing. The button works the first time all the same.
	server = { devices: [], room: null, chose: null };
	for (const user of [ANNA, BEN]) await signsIn(await open(user));
	await at(anna).rekeyE2eeRoom(CHANNEL, true);
	expect([server.devices.length, server.room!.keys.length]).toEqual([3, 3]);

	// An answer from before it signed in says nothing about that, and costs no second request.
	const phone = await open(BEN);
	const old = Response.json(statusFor(BEN));
	let arrives: (answer: Response) => void = () => {};
	between = (path) => path === 'status' ? new Promise((resolve) => { arrives = resolve; }) : null;
	const early = at(phone).getE2eeRoomStatus(CHANNEL);
	await signsIn(phone);
	arrives(old);
	await early;
	let asked = 0;
	between = (path) => { if (path === '/devices') asked += 1; };
	await signsIn(phone);
	expect(asked).toBe(0);
});

test('a device that never knew the chat starts it: the others go on with that key and still read what was', async () => {
	const { anna, ben, before } = await anEncryptedChat();
	forgets();
	const phone = await open(BEN);
	for (const browser of [anna, ben, phone]) await signsIn(browser);
	await at(phone).enableE2eeRoom(CHANNEL, [], { byItself: true });
	later();
	await everybodyReads([anna, ben, phone], [await writes(phone, 'from the phone'), await writes(anna, 'from the old one')]);
	await everybodyReads([anna, ben], [before]);
	expect(changes).toEqual(['enable']);
});

test('two devices start at the same time: the server takes one key, and both go on with that', async () => {
	const { anna, ben } = await anEncryptedChat();
	forgets();
	await signsIn(anna);
	await signsIn(ben);
	later();
	let first: Message | null = null;
	between = async (path) => {
		if (path !== '/enable' || first) return;
		between = () => null;
		first = await writes(ben, 'Ben was quicker');
		at(anna);
	};
	const second = await writes(anna, 'Anna a moment later');
	expect(changes).toEqual(['enable', 'enable']);
	await everybodyReads([anna, ben], [first!, second]);

	// The same with an ordinary key update.
	await signsIn(await open(BEN));
	later();
	changes = [];
	first = null;
	between = async (path) => {
		if (path !== '/rekey' || first) return;
		between = () => null;
		first = await writes(ben, 'quicker again');
		at(anna);
	};
	await everybodyReads([anna, ben], [await writes(anna, 'and later again'), first!]);
	expect(changes).toEqual(['rekey', 'rekey']);

	// Somebody else has done it before the question went out: it is not done twice.
	changes = [];
	const now = server.room!.epoch;
	expect((await at(anna).rekeyE2eeRoom(CHANNEL, true)).epoch).toBe(now);
	expect(changes).toEqual([]);
});

test('a refusal that stays one is said, and a dead line is not asked a second time', async () => {
	const { anna, ben } = await anEncryptedChat();
	forgets();
	await signsIn(ben);
	later();
	let asked = 0;
	between = (path) => {
		if (path === 'status') asked += 1;
		return path === '/enable' ? Response.json({ error: 'Conversation membership changed.' }, { status: 409 }) : null;
	};
	await expect(at(anna).rekeyE2eeRoom(CHANNEL, true)).rejects.toThrow('membership changed');
	expect(asked).toBe(2);
	between = (path) => {
		if (path === 'status') asked += 1;
		if (path === '/enable') throw new TypeError('Failed to fetch');
	};
	await expect(at(anna).rekeyE2eeRoom(CHANNEL, true)).rejects.toThrow('Failed to fetch');
	expect(asked).toBe(3);
	// This time the key gets there, and only then the line dies. What is known by now is enough for the message.
	between = (path) => { if (path === '/enable') between = () => { throw new TypeError('Failed to fetch'); }; };
	const after = await writes(anna, 'it goes on');
	between = () => null;
	await everybodyReads([anna, ben], [after]);
});

test('an AI account in the chat had no key before and gets none now, and nobody waits for it', async () => {
	ais = [AN_AI];
	const { anna, ben } = await anEncryptedChat();
	forgets('pending');
	await signsIn(ben);
	const after = await writes(anna, 'without the AI');
	expect(served(server.room!.keys)).not.toContain(`${AN_AI},`);
	await everybodyReads([anna, ben], [after]);
});

for (const way of ['the server forgets it, and another device starts again', 'another device updates the key', 'this device updates the key'] as const) {
	test(`a key that no message has needed here yet is not lost when the next one comes: ${way}`, async () => {
		const { anna, ben } = await anEncryptedChat();
		const phone = await open(ANNA);
		await signsIn(phone);
		const unopened = await writes(phone, 'for later');
		await at(ben).getE2eeRoomStatus(CHANNEL);
		const keys = () => [...ben.store.keys()].filter((key) => key.includes('e2ee-room-key')).length;
		expect(keys()).toBe(1);
		if (way.startsWith('the server')) {
			forgets();
			// Whoever wrote it has to be there again too: what nobody knows cannot be checked.
			for (const browser of [ben, phone]) await signsIn(browser);
		} else await signsIn(await open(ANNA));
		const next = await writes(way.startsWith('this') ? ben : anna, 'with the next one');
		await at(ben).getE2eeRoomStatus(CHANNEL);
		await everybodyReads([ben, await open(BEN, ben.store)], [unopened, next]);
		expect(keys()).toBe(3);
	});
}

test('keeping a key asks the server for nothing, and the device that made it is not known by that', async () => {
	const { anna, ben } = await anEncryptedChat();
	const has = (browser: Browser, part: string) => [...browser.store.keys()].filter((key) => key.includes(part));
	const known = has(ben, 'e2ee-pin');
	const phone = await open(ANNA);
	await signsIn(phone);
	const fromThePhone = await writes(phone, 'from the phone');
	await at(ben).getE2eeRoomStatus(CHANNEL);
	await signsIn(await open(ANNA));
	await writes(anna, 'the next one');
	await at(ben).getE2eeRoomStatus(CHANNEL);
	expect(has(ben, 'e2ee-pin')).toEqual(known);
	// So a key update from here still asks about it. Only a message that is read makes its sender known, as ever.
	await signsIn(await open(BEN));
	const { deviceId } = JSON.parse(phone.store.get(has(phone, 'e2ee-device')[0])!);
	const asks = await at(ben).rekeyE2eeRoom(CHANNEL, false).catch((error) => error);
	expect(asks.devices.map((device: Device) => device.deviceId)).toContain(deviceId);
	await everybodyReads([ben], [fromThePhone]);
	expect(has(ben, 'e2ee-pin')).toHaveLength(known.length + 1);

	// The list that is written down here has this device as removed: then its key stays shut, and nobody signs in for that.
	await signsIn(await open(ANNA));
	await writes(anna, 'and one more');
	await at(ben).getE2eeRoomStatus(CHANNEL);
	const [place] = has(ben, 'e2ee-room-status'), written = JSON.parse(ben.store.get(place)!);
	for (const device of written.devices) if (device.userId === BEN) device.revokedAt = 'yesterday';
	ben.store.set(place, JSON.stringify(written));
	await signsIn(await open(ANNA));
	await writes(anna, 'the last one');
	later();
	let asked = 0;
	between = (path) => { if (path === '/devices') asked += 1; };
	await at(ben).getE2eeRoomStatus(CHANNEL);
	expect(asked).toBe(0);
});

test('the newest answer is still busy with one key when the answer before it brings another: none is lost', async () => {
	const { anna, ben } = await anEncryptedChat();
	const messages: Message[] = [], answers: Response[] = [];
	for (const words of ['the first new key', 'the second', 'the third']) {
		await signsIn(await open(ANNA));
		messages.push(await writes(anna, words));
		answers.push(Response.json(statusFor(BEN)));
	}
	const arrives: Array<(answer: Response) => void> = [], questions: Array<Promise<unknown>> = [];
	between = (path) => path === 'status' ? new Promise((resolve) => { arrives.push(resolve); }) : null;
	const until = async (good: () => boolean) => { while (!good()) await new Promise((done) => setTimeout(done, 0)); };
	const asks = async () => { questions.push(at(ben).getE2eeRoomStatus(CHANNEL)); await until(() => arrives.length === questions.length); };
	await asks();
	arrives[0](answers[0]);
	await questions[0];
	await asks();
	await asks();
	const { subtle } = crypto, { verify } = subtle;
	let busy = false, goes = () => {};
	const free = new Promise<void>((done) => { goes = done; });
	subtle.verify = async (...args: Parameters<typeof verify>) => { if (!busy) { busy = true; await free; } return verify.apply(subtle, args); };
	try {
		arrives[2](answers[2]);
		await until(() => busy);
		arrives[1](answers[1]);
		await questions[1];
		goes();
		await questions[2];
	} finally { subtle.verify = verify; }
	between = () => null;
	await everybodyReads([ben], messages);
});

test('an old message opens with what this device remembers: the key that came with the last answer, and the device that wrote it', async () => {
	const { anna, ben } = await anEncryptedChat();
	const phone = await open(ANNA);
	await signsIn(phone);
	await writes(anna, 'a key for three');
	const unseen = await writes(phone, 'from a device that is not back yet');
	await at(ben).getE2eeRoomStatus(CHANNEL);
	forgets();
	await everybodyReads([await open(BEN, ben.store)], [unseen]);
});

test('an answer from before the loss that comes late changes nothing, and nobody else can say "it starts again"', async () => {
	const { anna, ben } = await anEncryptedChat();
	const old = Response.json(statusFor(ANNA));
	let arrives: (answer: Response) => void = () => {};
	between = () => new Promise((resolve) => { arrives = resolve; });
	const early = at(anna).getE2eeRoomStatus(CHANNEL);
	between = () => null;
	forgets();
	await signsIn(ben);
	expect((await at(anna).getE2eeRoomStatus(CHANNEL)).startsAgain).toBe('itself');
	arrives(old);
	expect((await early).startsAgain).toBe('itself');
	await writes(anna, 'goes on');
	between = (path) => path === 'status' ? Response.json({ ...statusFor(ANNA), startsAgain: 'itself' }) : null;
	expect((await at(anna).getE2eeRoomStatus(CHANNEL)).startsAgain).toBeUndefined();
});

test('the line changes at any moment while the answer arrives: the words never go out readable', async () => {
	const { anna, ben } = await anEncryptedChat();
	forgets();
	await signsIn(anna);
	await signsIn(ben);
	for (let moment = 0; moment < 30; moment += 1) {
		server.room = null;
		later(1);
		newLine();
		between = () => {
			between = () => null;
			newLine();
			const answer = Response.json(statusFor(ANNA));
			const words = answer.json();
			answer.json = async () => {
				const value = await words;
				void (async () => { for (let step = 0; step < moment; step += 1) await null; connected.set(false); })();
				return value;
			};
			return answer;
		};
		expect([moment, await at(anna).encryptMessageForChannel(CHANNEL, 'hello', 'text')]).toEqual([moment, expect.objectContaining({ epoch: server.room!.epoch })]);
	}
});
