/** The server refuses a message for a reason the app can do something about. It does it, once, and says nothing. */
import { beforeEach, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';
import { arrive, back, channelMessages, device, kept, load, lose, mine, moment, openPage, ROOMS, row, rows, server, settle, told, waiting } from '../../test/lineFixture';
import type { Message } from './socket-types';

/** Private rooms seal here with a paper envelope: what is inside can be read in the test, never by the app. */
const PAPER = 'wabi-e2ee-v1:';
const realE2ee = await import('./e2ee');
const { isE2eeEnvelopeText, markE2eeObserved, rememberE2eeRead } = await import('./e2eeEnvelope');
/** How a room is sealed now: with which key, and for whom. `known`: this device knew that before it asked. */
type Seal = { key: number; membershipRevision?: string; known?: boolean; fails?: boolean };
let seals: Record<string, Seal> = {};
let forgotten: string[] = [];
/** This device cannot open an envelope yet. */
let closed = false;
const inside = (text: string) => JSON.parse(text.slice(PAPER.length));
mock.module('./e2ee', () => ({
	...realE2ee,
	standing: (channelId: string) => seals[channelId]?.known ? 'sealed' : 'readable',
	forgetReadable: (channelId: string) => { forgotten.push(channelId); },
	encryptMessageForChannel: async (channelId: string, text: string, type: string, options: Record<string, unknown> = {}) => {
		await null;
		const now = seals[channelId];
		if (!now) return null;
		if (now.fails) throw new Error('New or changed E2EE devices require verification before rekeying.');
		const { key, membershipRevision } = now;
		const wireText = `${PAPER}${JSON.stringify({ text, type, ...options, key, membershipRevision })}`;
		return { wireText, wireType: 'text', wireOptions: { encrypted: true }, epoch: key, membershipRevision };
	},
	prepareIncomingE2eeMessage: async (_channelId: string, message: Message) => {
		await null;
		if (closed || !isE2eeEnvelopeText(message.text)) return message;
		const { key: _key, membershipRevision: _members, ...fields } = { ...inside(message.text!), e2ee: true, encrypted: true };
		return rememberE2eeRead(markE2eeObserved({ ...message, ...fields }), message.text!, fields);
	}
}));

const { sendMessage } = await import('./messageStore');
const { QueueManager } = await import('./wabidb/queue/manager');

/** What was asked of the server beside the connection, and what it says when somebody wants into a room. */
let asked: string[] = [];
let entering: () => Response | Promise<Response>;
const usual = globalThis.fetch;
globalThis.fetch = ((input: unknown, init?: RequestInit) => {
	const path = new URL(String(input)).pathname;
	asked.push(path);
	return path.endsWith('/attic/join') ? Promise.resolve().then(entering) : usual(input as string, init);
}) as typeof fetch;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const DM = { id: 'dm-1-2', type: 'dm', name: 'dm', members: ['user-1', 'user-2'] };
const GROUP = { id: 'group-1', type: 'group', name: 'Trip', ownerId: 'user-1', members: ['user-1', 'user-2'], membershipRevision: '1' };
beforeEach(() => {
	seals = {}; forgotten = []; asked = []; server.run = undefined;
	entering = () => json({ joined: true, channelId: 'attic' });
	ROOMS.splice(2, ROOMS.length, { ...DM }, { ...GROUP, members: [...GROUP.members] });
});

type Line = Awaited<ReturnType<typeof openPage>>;
type Sent = { channelId: string; clientMessageId: string; text: string };
const sent = (line: Line): Sent[] => line.all('message');
const refuses = (line: Line, message: Sent, code: string) =>
	line.receive('message-error', { channelId: message.channelId, clientMessageId: message.clientMessageId, code, outcome: 'rejected', error: 'English.' });
const takes = (line: Line, message: Sent, messageId = 'm1') =>
	line.receive('message-accepted', { channelId: message.channelId, clientMessageId: message.clientMessageId, messageId, timestamp: Date.now() });
/** Until the way back is called, the channel does not open. */
function holdTheDoor(): () => void {
	let letGo = () => {};
	const until = new Promise<void>((go) => { letGo = go; });
	entering = () => until.then(() => json({ joined: true, channelId: 'attic' }));
	return letGo;
}
/** Written without a line, and now there is one. */
async function waited(channelId: string, ...texts: string[]): Promise<Line> {
	await openPage();
	await lose();
	for (const text of texts) await sendMessage(channelId, text);
	return back();
}

test('it waited for a channel this person never entered: the app enters it, and the message goes out once more', async () => {
	const line = await waited('attic', 'hello up there');
	const [first] = sent(line);
	asked = [];
	refuses(line, first, 'access_denied');
	expect(row(first.clientMessageId, 'attic')?.deliveryState).toBe('sending');
	await settle();
	expect(asked).toEqual(['/api/channels/attic/join']);
	const [, second] = sent(line);
	expect(second).toEqual({ ...first, clientMessageId: second.clientMessageId });
	expect(second.clientMessageId).not.toBe(first.clientMessageId);
	takes(line, second);
	await settle();
	expect(sent(line)).toHaveLength(2);
	expect(rows('attic').map(({ id, deliveryState }) => [id, deliveryState])).toEqual([['m1', undefined]]);
	expect([kept.size, told()]).toEqual([0, []]);
});

test('refused once more, or the channel does not open: it stays with the reason, its writer is told once, and nothing is tried a third time', async () => {
	const why = ["Not sent to attic: You can't write in this room."];
	let line = await waited('attic', 'hello up there');
	refuses(line, sent(line)[0], 'access_denied');
	await settle();
	// The server can answer the very moment the message has left.
	refuses(line, sent(line)[1], 'access_denied');
	await settle();
	expect(sent(line)).toHaveLength(2);
	expect([...kept.values()]).toMatchObject([{ status: 'failed', reason: 'access_denied', payload: { text: 'hello up there' } }]);
	expect(told()).toEqual(why);

	const answers: [() => Response, string[]][] = [
		[() => json({ error: 'You cannot join this channel.' }, 403), why],
		[() => { throw new TypeError('Failed to fetch'); }, ['Not sent to attic: The server gave no answer.']]
	];
	for (const [answer, reason] of answers) {
		entering = answer;
		line = await waited('attic', 'hello up there');
		refuses(line, sent(line)[0], 'access_denied');
		await settle();
		expect(sent(line)).toHaveLength(1);
		expect(rows('attic')).toMatchObject([{ text: 'hello up there', deliveryState: 'failed', deliveryOutcome: 'rejected' }]);
		expect(told()).toEqual(reason);
	}
});

test('a private chat is entered by nobody: a refusal there stays a refusal', async () => {
	const line = await waited(DM.id, 'hello');
	asked = [];
	refuses(line, sent(line)[0], 'access_denied');
	await settle();
	expect([sent(line).length, asked]).toEqual([1, []]);
	expect([...kept.values()]).toMatchObject([{ status: 'failed', reason: 'access_denied' }]);
});

test('the line goes in the middle of it: the message waits again, and goes with the next one', async () => {
	for (const open of [() => json({ joined: true, channelId: 'attic' }), () => { throw new TypeError('Failed to fetch'); }]) {
		const line = await waited('attic', 'hello up there');
		let letGo = () => {};
		entering = () => new Promise<void>((go) => { letGo = go; }).then(open);
		refuses(line, sent(line)[0], 'access_denied');
		await settle();
		await lose();
		letGo();
		await settle();
		expect(waiting().map(({ attemptedAt, payload }) => [attemptedAt, payload.text])).toEqual([[undefined, 'hello up there']]);
		expect(rows('attic')).toMatchObject([{ text: 'hello up there', deliveryState: 'queued' }]);
		expect(told()).toEqual([]);
		entering = () => json({ joined: true, channelId: 'attic' });
		const next = await back();
		expect(sent(next)).toMatchObject([{ channelId: 'attic', text: 'hello up there' }]);
	}
});

test('nobody knows how long the room keeps things, and the message waits again: from then on it is written down like any other that waits', async () => {
	ROOMS[1].autoDeleteAfter = undefined;
	try {
		const line = await openPage();
		await sendMessage('attic', 'hello up there');
		await settle();
		expect(kept.size).toBe(0);
		const letGo = holdTheDoor();
		refuses(line, sent(line)[0], 'access_denied');
		await settle();
		await lose();
		letGo();
		await settle();
		expect(rows('attic')).toMatchObject([{ text: 'hello up there', deliveryState: 'queued' }]);
		expect(waiting().map(({ attemptedAt, payload }) => [attemptedAt, payload.text])).toEqual([[undefined, 'hello up there']]);
	} finally { delete ROOMS[1].autoDeleteAfter; }
});

test('two of them keep their order, and what is written in the middle of it comes after them', async () => {
	const line = await waited('attic', 'first', 'second');
	const letGo = holdTheDoor();
	for (const message of sent(line)) refuses(line, message, 'access_denied');
	await settle();
	await sendMessage('attic', 'third');
	expect(sent(line).map(({ text }) => text)).toEqual(['first', 'second']);
	letGo();
	await settle();
	expect(sent(line).map(({ text }) => text)).toEqual(['first', 'second', 'first', 'second', 'third']);
	expect(rows('attic').map(({ text, deliveryState }) => [text, deliveryState])).toEqual([['first', 'sending'], ['second', 'sending'], ['third', 'sending']]);
});

test('two of them, and the line goes with the first: both wait again, and go in their order over the next one', async () => {
	const line = await waited('attic', 'first', 'second');
	const letGo = holdTheDoor();
	for (const message of sent(line)) refuses(line, message, 'access_denied');
	await settle();
	await lose();
	letGo();
	await settle();
	expect(rows('attic').map(({ text, deliveryState }) => [text, deliveryState])).toEqual([['first', 'queued'], ['second', 'queued']]);
	const next = await back();
	expect(sent(next).map(({ text }) => text)).toEqual(['first', 'second']);
	expect(told()).toEqual([]);
});

test('that the server refused it is written down before anything else, so no other tab sends it again. Its row and its writer hear nothing of that', async () => {
	server.run = 'one';
	const line = await waited('attic', 'hello up there');
	const [first] = sent(line);
	const letGo = holdTheDoor();
	refuses(line, first, 'access_denied');
	await settle();
	expect([...kept.values()]).toMatchObject([{ status: 'failed', deliveryOutcome: 'rejected', reason: 'access_denied' }]);
	expect(rows('attic')).toMatchObject([{ text: 'hello up there', deliveryState: 'sending' }]);
	expect(await new QueueManager().claimRepeat(first.clientMessageId)).toBe(false);
	letGo();
	await settle();
	expect(sent(line)).toHaveLength(2);
	expect([...kept.values()].map(({ payload }) => payload.clientMessageId)).toEqual([sent(line)[1].clientMessageId]);
	expect([rows('attic').length, told()]).toEqual([1, []]);
});

test('another tab sent it once more before the refusal was heard here: that one may be there, so no new one goes out beside it', async () => {
	server.run = 'one';
	const line = await waited('attic', 'hello up there');
	const [first] = sent(line);
	expect(await new QueueManager().claimRepeat(first.clientMessageId)).toBe(true);
	refuses(line, first, 'access_denied');
	await settle();
	expect(sent(line)).toHaveLength(1);
	expect(rows('attic')).toMatchObject([{ text: 'hello up there', deliveryState: 'failed', deliveryOutcome: 'unknown' }]);
	expect([...kept.values()]).toMatchObject([{ status: 'failed', deliveryOutcome: 'unknown' }]);
	expect(told()).toEqual(['Your message to attic may not have arrived.']);
});

test('its writer presses “Try again” in another window while this one puts it right: it goes once, also when the line goes here', async () => {
	server.run = 'one';
	for (const lineGoes of [false, true]) {
		const line = await waited('attic', 'hello up there');
		const [first] = sent(line);
		const letGo = holdTheDoor();
		refuses(line, first, 'access_denied');
		await settle();
		const other = new QueueManager();
		expect(await other.claimAnew(first.clientMessageId)).toBe(true);
		if (lineGoes) await lose();
		letGo();
		await settle();
		const now = lineGoes ? await back() : line;
		await moment();
		expect([sent(now).length, told()]).toEqual([lineGoes ? 0 : 1, []]);
		expect([...kept.values()]).toMatchObject([{ status: 'failed', deliveryOutcome: 'rejected' }]);
	}
});

test('the device cannot write it down: nothing is put right, and its writer reads why', async () => {
	const line = await waited('attic', 'hello up there');
	device.during = () => { throw new Error('The disk is gone.'); };
	refuses(line, sent(line)[0], 'access_denied');
	await moment();
	device.during = null;
	expect(sent(line)).toHaveLength(1);
	expect(rows('attic')).toMatchObject([{ text: 'hello up there', deliveryState: 'failed', deliveryOutcome: 'rejected', deliveryError: "Not sent: You can't write in this room." }]);
	expect(told()).toEqual(["Not sent to attic: You can't write in this room."]);
});

test('sealed with keys that no longer hold: it is sealed anew with everything in it, once', async () => {
	seals[DM.id] = { key: 1, known: true };
	const line = await openPage();
	const answer = { replyTo: 'm0', isSpoiler: true };
	await sendMessage(DM.id, 'the cat', 'text', answer);
	seals[DM.id] = { key: 2, known: true };
	refuses(line, sent(line)[0], 'e2ee_required');
	await settle();
	expect(sent(line).map(({ text }) => inside(text))).toMatchObject([{ text: 'the cat', ...answer, key: 1 }, { text: 'the cat', ...answer, key: 2 }]);
	expect(rows(DM.id)).toMatchObject([{ text: 'the cat', ...answer, deliveryState: 'sending' }]);
	expect(told()).toEqual([]);
	// Refused again: from here on it is its writer's.
	refuses(line, sent(line)[1], 'e2ee_required');
	await settle();
	expect(sent(line)).toHaveLength(2);
	expect(rows(DM.id)).toMatchObject([{ text: 'the cat', deliveryState: 'failed', deliveryError: 'Not sent: The encryption of this conversation changed meanwhile. Try again.' }]);
	expect(told()).toHaveLength(1);
});

test('refused while its envelope is still closed in the room: it is opened for that, and sealed anew', async () => {
	seals[DM.id] = { key: 1, known: true };
	await openPage();
	await lose();
	await sendMessage(DM.id, 'the cat');
	closed = true;
	let line: Line;
	try {
		await load({ [DM.id]: [] });
		line = await arrive();
		await settle();
		expect(rows(DM.id)[0].text).toStartWith(PAPER);
	} finally { closed = false; }
	seals[DM.id] = { key: 2, known: true };
	refuses(line, sent(line)[0], 'e2ee_required');
	await settle();
	expect(sent(line).map(({ text }) => inside(text))).toMatchObject([{ text: 'the cat', key: 1 }, { text: 'the cat', key: 2 }]);
	expect(rows(DM.id)).toMatchObject([{ text: 'the cat', deliveryState: 'sending' }]);
	expect(told()).toEqual([]);
});

test('readable words for a chat that has been encrypted since: where this device knows it, the server never sees them', async () => {
	const readable = 'see you at eight';
	await openPage();
	await lose();
	await sendMessage(DM.id, readable);
	seals[DM.id] = { key: 1, known: true };
	let line = await back();
	expect(sent(line).map(({ text }) => inside(text).text)).toEqual([readable]);
	expect(rows(DM.id)).toMatchObject([{ text: readable, encrypted: true, deliveryState: 'sending' }]);
	expect(kept.size).toBe(1);

	// It was turned on only a moment ago: then the refusal tells. After that an older "not encrypted" counts no longer.
	seals = {};
	line = await waited(DM.id, readable);
	expect(sent(line)[0].text).toBe(readable);
	seals[DM.id] = { key: 1 };
	refuses(line, sent(line)[0], 'e2ee_required');
	await settle();
	expect(forgotten).toContain(DM.id);
	expect(inside(sent(line)[1].text).text).toBe(readable);
	expect(told()).toEqual([]);
});

test('in a group it goes only to the people it was written for', async () => {
	seals[GROUP.id] = { key: 1, membershipRevision: '1', known: true };
	const line = await openPage();
	await sendMessage(GROUP.id, 'surprise for Kai');
	// Only a key changed: the same people.
	seals[GROUP.id] = { key: 2, membershipRevision: '1', known: true };
	refuses(line, sent(line)[0], 'e2ee_required');
	await settle();
	expect(sent(line).map(({ text }) => inside(text).key)).toEqual([1, 2]);
	takes(line, sent(line)[1]);
	await sendMessage(GROUP.id, 'another one');
	seals[GROUP.id] = { key: 3, membershipRevision: '2', known: true };
	refuses(line, sent(line)[2], 'e2ee_required');
	await settle();
	expect(sent(line)).toHaveLength(3);
	expect(rows(GROUP.id).at(-1)).toMatchObject({ text: 'another one', deliveryState: 'failed',
		deliveryError: 'Not sent: Somebody joined or left this group while it waited. See who is here now, then try again.' });
});

test('its files lie open, or it cannot be sealed: it stays, and its writer is told once', async () => {
	for (const [now, fields, code, reason] of [
		[{ key: 1 }, { fileUrl: '/api/uploads/cat.jpg', fileName: 'cat.jpg' }, 'e2ee_attachment_invalid', 'Its files were not encrypted for this conversation. Attach them here again.'],
		[{ key: 1, fails: true }, {}, 'e2ee_required', 'The encryption of this conversation changed meanwhile. Try again.']
	] as const) {
		seals = {};
		const line = await openPage();
		channelMessages.update((all) => ({ ...all, [DM.id]: [mine('d0', 'earlier')] }));
		await sendMessage(DM.id, 'the cat', 'text', fields);
		seals[DM.id] = now;
		refuses(line, sent(line)[0], 'e2ee_required');
		await settle();
		expect(sent(line)).toHaveLength(1);
		expect(rows(DM.id)).toMatchObject([{ id: 'd0' }, { text: 'the cat', ...fields, deliveryState: 'failed', deliveryError: `Not sent: ${reason}` }]);
		expect([...kept.values()]).toMatchObject([{ status: 'failed', reason: code }]);
		expect(told()).toHaveLength(1);
		expect(told()[0]).toEndWith(reason);
	}
});
