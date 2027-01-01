/** Open words for a private chat leave only when the server has said, over the connection that stands now, that the chat is readable. */
import { beforeEach, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';
import { back, channelMessages, kept, lose, mine, moment, openPage, ROOMS, rows, server, settle, told, until, waiting } from '../../test/lineFixture';
import type { Message } from './socket-types';

/** The real module asks the server and decides. Only its envelopes are made of paper here, so that the test can read them. */
const PAPER = 'wabi-e2ee-v1:';
const { ...real } = await import('./e2ee');
const { isE2eeEnvelopeText, markE2eeObserved, rememberE2eeRead } = await import('./e2eeEnvelope');
const inside = (text: string) => JSON.parse(text.slice(PAPER.length));
mock.module('./e2ee', () => ({
	...real,
	encryptMessageForChannel: async (channelId: string, text: string, type: string, options: Record<string, unknown> = {}, canWait?: boolean) => {
		try { return await real.encryptMessageForChannel(channelId, text, type, options, canWait); }
		catch (error) {
			const status = real.storedE2eeRoomStatus(channelId);
			if (!status?.enabled) throw error;
			const wireText = `${PAPER}${JSON.stringify({ text, type, ...options })}`;
			return { wireText, wireType: 'text', wireOptions: { encrypted: true }, epoch: status.epoch, membershipRevision: status.membershipRevision };
		}
	},
	prepareIncomingE2eeMessage: async (_channelId: string, message: Message) => {
		await null;
		if (!isE2eeEnvelopeText(message.text)) return message;
		const fields = { ...inside(message.text!), e2ee: true, encrypted: true };
		return rememberE2eeRead(markE2eeObserved({ ...message, ...fields }), message.text!, fields);
	}
}));

const { sendMessage } = await import('./messageStore');
const { editMessage, refusedEdits } = await import('./messageEdits');
const { askingHow, wayOf } = await import('./openWords');
const { patience } = await import('./unsentMessages');
const { disableScope, enableScope } = await import('./wabidb/scopes/registry');
askingHow.first = 3;
patience.ask = patience.late = 0;

const DM = 'dm-1-2', OTHER = 'dm-1-3';
const status = (enabled: boolean, more = {}) => ({ enabled, epoch: 1, membershipRevision: '1', currentMembershipRevision: '1', devices: [], missingUserIds: [], keyEnvelopes: [], ...more });
/** What the server says about a chat: that it is readable, that it is encrypted, a number for a refusal, or nothing while the line of the request is dead. */
type Word = 'readable' | 'sealed' | 'silent' | number;
let says: Record<string, Word> = {};
/** Every question that was asked about a chat. */
let asked: string[] = [];
/** Until then no question is answered. */
let slow: Promise<void> | null = null;
const usual = globalThis.fetch;
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
	const path = new URL(String(input)).pathname;
	if (path === '/api/e2ee/devices') return new Response('{}', { status: 503 });
	const room = path.match(/^\/api\/e2ee\/channels\/([^/]+)$/)?.[1];
	if (!room) return usual(input as string, init);
	asked.push(room);
	await slow;
	const word = says[room] ?? 'readable';
	if (word === 'silent') throw new TypeError('Failed to fetch');
	return typeof word === 'number' ? new Response('{"error":"No."}', { status: word }) : new Response(JSON.stringify(status(word === 'sealed')));
}) as typeof fetch;

/** This device has not heard of any chat yet. */
function nothingKnown(): void {
	says = {}; asked = []; slow = null; server.run = undefined;
	for (const key of [DM, OTHER]) real.forgetReadable(key);
	localStorage.removeItem(`wabi:e2ee-room-status:v1:https://one.example|1:${DM}`);
	ROOMS.splice(2, ROOMS.length, { id: DM, type: 'dm', name: 'dm', members: ['user-1', 'user-2'] }, { id: OTHER, type: 'dm', name: 'dm', members: ['user-1', 'user-3'] });
}
beforeEach(nothingKnown);

type Line = Awaited<ReturnType<typeof openPage>>;
const sent = (line: Line): { channelId: string; clientMessageId: string; text: string }[] => line.all('message');
const words = (line: Line) => sent(line).map(({ text }) => isE2eeEnvelopeText(text) ? inside(text) : text).map((what) => typeof what === 'string' ? `open: ${what}` : what.text);
/** The page is open, and this device has heard that the chat is readable. */
async function knowsReadable(messages: any[] = []): Promise<Line> {
	const line = await openPage();
	channelMessages.update((all) => ({ ...all, [DM]: messages }));
	await real.getE2eeRoomStatus(DM);
	asked = [];
	return line;
}

test('what waited for a chat that was encrypted meanwhile leaves sealed, in its order', async () => {
	await knowsReadable();
	await lose();
	for (const text of ['one', 'two', 'three']) await sendMessage(DM, text);
	expect(waiting().map(({ payload }) => payload.text)).toEqual(['one', 'two', 'three']);
	says[DM] = 'sealed';
	const line = await back();
	await until(() => sent(line).length === 3);
	expect(words(line)).toEqual(['one', 'two', 'three']);
	expect(rows(DM).map(({ text, deliveryState }) => [text, deliveryState])).toEqual([['one', 'sending'], ['two', 'sending'], ['three', 'sending']]);
	expect([kept.size, told()]).toEqual([3, []]);
	expect(JSON.stringify([...kept.values()].map(({ payload }) => payload.text.startsWith(PAPER)))).toBe('[true,true,true]');
});

test('still readable: it is asked about once, and everything goes as it is, a sealed one behind the open one before it. Other rooms do not wait for that', async () => {
	await knowsReadable();
	await lose();
	await sendMessage(DM, 'one');
	await sendMessage('hall', 'to everybody');
	await sendMessage(DM, `${PAPER}{"text":"two"}`);
	let letGo = () => {};
	slow = new Promise((go) => { letGo = go; });
	const line = await back();
	await moment();
	expect(words(line)).toEqual(['open: to everybody']);
	letGo();
	await until(() => sent(line).length === 3);
	expect(words(line)).toEqual(['open: to everybody', 'open: one', 'two']);
	expect(asked).toEqual([DM]);
	expect(wayOf(DM, 'three')).toBe('go');
});

test('the line stands and nobody says how the chat stands: the words stay here, and go when somebody does', async () => {
	for (const word of ['readable', 'sealed'] as const) {
		await knowsReadable();
		await lose();
		says[DM] = 'silent';
		const line = await back();
		expect(await sendMessage(DM, 'hello')).toMatchObject({ ok: true, queuedOffline: true });
		await moment(30);
		expect([sent(line).length, rows(DM).map(({ deliveryState }) => deliveryState), told()]).toEqual([0, ['queued'], []]);
		expect(asked.length).toBeGreaterThan(2);
		says[DM] = word;
		await until(() => sent(line).length > 0);
		expect(words(line)).toEqual([word === 'readable' ? 'open: hello' : 'hello']);
		expect(rows(DM)).toMatchObject([{ text: 'hello', deliveryState: 'sending' }]);
	}
});

test('a chat of which this device has heard nothing: without an answer the words stay in the message box', async () => {
	const line = await openPage();
	says[OTHER] = 'silent';
	expect(await sendMessage(OTHER, 'hello')).toMatchObject({ ok: false, told: true });
	expect([sent(line).length, kept.size, rows(OTHER).length, told().length]).toEqual([0, 0, 0, 1]);
});

test('the server says that this person is not in the chat: nothing goes out, and it says why', async () => {
	await knowsReadable();
	await lose();
	await sendMessage(DM, 'hello');
	says[DM] = 403;
	const line = await back();
	await until(() => rows(DM)[0]?.deliveryState === 'failed');
	expect(rows(DM)).toMatchObject([{ text: 'hello', deliveryState: 'failed', deliveryOutcome: 'rejected' }]);
	expect([...kept.values()]).toMatchObject([{ status: 'failed', reason: 'access_denied' }]);
	expect([sent(line).length, asked]).toEqual([0, [DM]]);
});

test('the server refuses open words, and the line goes before it has said more: over the next one they leave sealed', async () => {
	const line = await knowsReadable();
	await sendMessage(DM, 'hello');
	expect(words(line)).toEqual(['open: hello']);
	says[DM] = 'silent';
	const [{ channelId, clientMessageId }] = sent(line);
	line.receive('message-error', { channelId, clientMessageId, code: 'e2ee_required', outcome: 'rejected', error: 'English.' });
	await moment();
	await lose();
	says[DM] = 'sealed';
	const next = await back();
	await until(() => sent(next).length > 0);
	expect(words(next)).toEqual(['hello']);
	expect(told()).toEqual([]);
});

test('it went out open, no answer came, and the chat gets encrypted: it never goes open a second time, and its room is asked', async () => {
	server.run = 'one';
	const line = await knowsReadable();
	await sendMessage(DM, 'hello');
	says[DM] = 'silent';
	expect(wayOf(DM, 'hello')).toBe('go');
	line.receive('e2ee-room-updated', { channelId: DM, enabled: true });
	// From this moment on, whatever else of the app still has to be loaded for it.
	expect(wayOf(DM, 'hello')).toBe('ask');
	await moment();
	await lose();
	const next = await back();
	await moment(20);
	expect([sent(next).length, next.all('join-channel').includes(DM)]).toEqual([0, false]);
	says[DM] = 'sealed';
	await until(() => next.all('join-channel').includes(DM));
	next.receive('channel-messages', { channelId: DM, messages: [mine('m1', 'hello')] });
	await until(() => kept.size === 0);
	expect([sent(next).length, rows(DM).map(({ id }) => id)]).toEqual([0, ['m1']]);
});

test('an edit that waited: open where the chat is still readable, otherwise only as an envelope, and none of its words stay on the device beside that', async () => {
	// The server says that the chat keeps things, or does not say it: then what is on its way is held in memory only.
	for (const [word, keeps] of [['readable', true], ['sealed', true], ['readable', false], ['sealed', false]] as const) {
		nothingKnown();
		ROOMS[2].autoDeleteAfter = keeps ? null : undefined;
		await knowsReadable([mine('d1', 'before')]);
		await lose();
		expect(await editMessage(DM, 'd1', 'after')).toBe(true);
		says[DM] = word;
		const line = await back();
		const edits = () => line.all('edit-message').map(({ newText }) => newText);
		// Its room decides first, and that does not leave it alone with an old answer about the encryption.
		line.receive('channel-messages', { channelId: DM, messages: [mine('d1', 'before')] });
		await until(() => edits().length > 0);
		await settle();
		expect(edits().map((text) => isE2eeEnvelopeText(text) ? inside(text).text : `open: ${text}`)).toEqual([word === 'readable' ? 'open: after' : 'after']);
		expect(rows(DM)).toMatchObject([{ id: 'd1', text: 'after' }]);
		expect([...kept.values()].map(({ was }) => was)).toEqual(word === 'sealed' && !keeps ? [] : [['before']]);
		expect(get(refusedEdits)).toEqual({});
	}
});

test('an edit waits for the word about the chat, and another device changes the message meanwhile: it does not go over that', async () => {
	await knowsReadable([mine('d1', 'before')]);
	await lose();
	says[DM] = 'silent';
	const line = await back();
	expect(await editMessage(DM, 'd1', 'after')).toBe(true);
	line.receive('message-edited', { channelId: DM, messageId: 'd1', newText: 'from the phone' });
	says[DM] = 'readable';
	await moment(60);
	expect(line.all('edit-message')).toEqual([]);
	expect(rows(DM)).toMatchObject([{ id: 'd1', text: 'from the phone' }]);
	expect(get(refusedEdits).d1).toMatchObject({ words: 'after', reason: 'The message was changed on another device meanwhile.' });
});

test('nothing may be kept here for later: without a connection that is what is said, at once. When one comes while the chat is being asked about, nothing leaves on an old answer', async () => {
	const why = 'There is no connection, and “Send chat messages later” is off in Settings › Storage.';
	await knowsReadable([mine('d1', 'before')]);
	disableScope('corechat');
	try {
		await lose();
		expect(await sendMessage(DM, 'hello')).toMatchObject({ ok: false, told: true });
		expect(await editMessage(DM, 'd1', 'after')).toBe(false);
		expect([asked, told()]).toEqual([[], [`Not sent: ${why}`, `The edit was not saved. ${why}`]]);

		await back();
		let letGo = () => {};
		slow = new Promise((go) => { letGo = go; });
		says[DM] = 'silent';
		const sending = [sendMessage(DM, 'hello'), editMessage(DM, 'd1', 'after')];
		await moment();
		await lose();
		const line = await back();
		letGo();
		expect(await Promise.all(sending)).toMatchObject([{ ok: false, told: true }, false]);
		expect([sent(line), line.all('edit-message'), rows(DM).map(({ text }) => text)]).toEqual([[], [], ['before']]);
	} finally { enableScope('corechat'); }
});

test('an edit over a line that stands, and nobody says how the chat stands: it waits like a message', async () => {
	await knowsReadable([mine('d1', 'before')]);
	await lose();
	says[DM] = 'silent';
	const line = await back();
	expect(await editMessage(DM, 'd1', 'after')).toBe(true);
	await moment(20);
	expect([line.all('edit-message').length, told()]).toEqual([0, []]);
	expect(rows(DM)).toMatchObject([{ text: 'after', deliveryState: 'sending' }]);
	says[DM] = 'sealed';
	await until(() => line.all('edit-message').length > 0);
	expect(inside(line.all('edit-message')[0].newText).text).toBe('after');
});
