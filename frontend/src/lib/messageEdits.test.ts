import { expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';
import { arrive, back, channelMessages, drawn, hangUp, kept, device, load, lose, mine, moment, openPage, ROOMS, row, rows, settle, silence, SERVER, toasts, told, until, waiting } from '../../test/lineFixture';
import type { Message } from './socket-types';
import en from './i18n/locales/en.json';

/** Private chats seal here with a paper envelope: what is inside can be read in the test, never by the app. */
const PAPER = 'wabi-e2ee-v1:';
const realE2ee = await import('./e2ee');
const { E2EE_READ, isE2eeEnvelopeText, markE2eeObserved, rememberE2eeRead } = await import('./e2eeEnvelope');
const seal = (fields: Record<string, unknown>) => `${PAPER}${JSON.stringify(fields)}`;
const opened = (message: Message): Message => {
	if (!isE2eeEnvelopeText(message.text)) return message;
	const fields = { ...JSON.parse(message.text.slice(PAPER.length)), e2ee: true, encrypted: true };
	return rememberE2eeRead(markE2eeObserved({ ...message, ...fields }), message.text, fields);
};
/** The key everything is sealed with now, for whom, and what somebody does while that is under way. */
const sealing = { key: 1, membershipRevision: undefined as string | undefined, meanwhile: null as null | (() => unknown) };
let forgotten: string[] = [];
mock.module('./e2ee', () => ({
	...realE2ee,
	standing: () => 'readable',
	forgetReadable: (channelId: string) => { forgotten.push(channelId); },
	encryptMessageForChannel: async (channelId: string, text: string, type: string, options: Record<string, unknown> = {}) => {
		const { key, membershipRevision, meanwhile } = sealing;
		sealing.meanwhile = null;
		await meanwhile?.();
		return key && /^(dm|group)-/.test(channelId) ? { wireText: seal({ text, type, ...options, key }), wireType: 'text', wireOptions: {}, epoch: key, membershipRevision } : null;
	},
	prepareIncomingE2eeMessage: async (_channelId: string, message: Message) => { await null; return opened(message); }
}));

const { deleteMessage } = await import('./messageStore');
const links = await import('./messageLinks');
/** Messages that somebody was led to. */
const ledTo: string[][] = [];
mock.module('./messageLinks', () => ({ ...links, openMessage: (...where: string[]) => { ledTo.push(where); } }));
const { editMessage, editPatience, forgetRefusedEdit, refusedEdits, rememberTypedEdit, typedEdit } = await import('./messageEdits');
const { refusedEditActs, unsentActs } = await import('./unsentActions');
const { clearAuthSession, getAuthToken, setAuthToken } = await import('./authSession');
const { groupMembership } = await import('./groupAccess');
const { closeRun, historyRun, openRun } = await import('./historyRuns');
const { disableScope, enableScope } = await import('./wabidb/scopes/registry');
const { QueueManager } = await import('./wabidb/queue/manager');
const { getWabiDB } = await import('./wabidb');
const { PATIENT_RECEIPT_MS } = await import('./messageDelivery');
editPatience.say = editPatience.ask = 0;

type Line = Awaited<ReturnType<typeof openPage>>;
const hall = (...messages: any[]) => ({ channelId: 'hall', messages });
const edits = (line: Line) => line.all('edit-message').map(({ messageId, newText }) => `${messageId}: ${newText}`);
/** The server tells the room that it has an edit. */
const says = (line: Line, newText: string, messageId = 'm1', channelId = 'hall') => line.receive('message-edited', { channelId, messageId, newText });
const refuses = (line: Line, code = 'muted', more = {}) => line.receive('edit-error', { messageId: 'm1', code, error: 'English.', ...more });
const left = (id = 'm1') => get(refusedEdits)[id];
const NOT_SAVED = 'The edit was not saved. ';
const IN_HALL = 'Your edit in hall was not saved. ';
const MUTED = 'You are muted here.';
const ELSEWHERE = 'The message was changed on another device meanwhile.';

test('the new words show at once, and count as saved only when the server says so', async () => {
	const line = await openPage([mine('m1', 'before')]);
	expect(await editMessage('hall', 'm1', 'after')).toBe(true);
	await settle();
	expect(line.all('edit-message')).toEqual([{ channelId: 'hall', messageId: 'm1', newText: 'after' }]);
	expect(row('m1')).toMatchObject({ text: 'after', isEdited: true });
	expect(row('m1')?.deliveryState).toBeUndefined();
	expect([...kept.values()]).toMatchObject([{ type: 'edit-message', status: 'pending', was: ['before'], payload: { newText: 'after' } }]);
	says(line, 'after');
	await settle();
	expect(row('m1')).toMatchObject({ text: 'after', isEdited: true });
	expect(kept.size).toBe(0);
});

test('the server’s word for an edit takes the mark away, whatever happened to it before', async () => {
	const line = await openPage([mine('m1', 'after', { deliveryState: 'queued', deliveryError: 'old words', deliveryOutcome: 'unknown' })]);
	says(line, 'after');
	expect(row('m1')).toMatchObject({ text: 'after', isEdited: true });
	expect(row('m1')?.deliveryState ?? row('m1')?.deliveryError ?? row('m1')?.deliveryOutcome).toBeUndefined();
});

test('no answer: the row says that it is on its way, and after a while the room is asked what it has', async () => {
	for (const [there, text] of [['before', 'before'], ['after', 'after']]) {
		const line = await openPage([mine('m1', 'before')]);
		await editMessage('hall', 'm1', 'after');
		const joined = line.all('join-channel').length;
		await moment();
		expect(row('m1')).toMatchObject({ text: 'after', deliveryState: 'sending' });
		expect(line.all('join-channel').slice(joined)).toEqual(['hall']);
		line.receive('channel-messages', hall(mine('m1', there)));
		await settle();
		expect(row('m1')?.text).toBe(text);
		expect(row('m1')?.deliveryState).toBeUndefined();
		expect(told()).toEqual(there === 'after' ? [] : [`${IN_HALL}The server gave no answer.`]);
		expect(left()?.words).toBe(there === 'after' ? undefined : 'after');
		expect(edits(line)).toHaveLength(1);
	}
});

test('a message too old to be among the latest: the edit goes out once more, and then its writer decides', async () => {
	const line = await openPage([mine('m1', 'before')]);
	await editMessage('hall', 'm1', 'after');
	for (const tries of [2, 2]) {
		await moment();
		line.receive('channel-messages', hall(mine('m9', 'much later')));
		await settle();
		expect(edits(line)).toHaveLength(tries);
	}
	expect(left()).toMatchObject({ words: 'after', reason: 'The server gave no answer.' });
});

test('the room comes again while an edit is on its way: the writer goes on seeing their words', async () => {
	const line = await openPage([mine('m1', 'before')]);
	await editMessage('hall', 'm1', 'after');
	line.receive('channel-messages', hall(mine('m1', 'before')));
	expect(row('m1')?.text).toBe('after');
	refuses(line);
	expect(row('m1')?.text).toBe('before');
});

test('the line drops before the answer: the room tells whether it arrived, and only what did not goes out again', async () => {
	for (const [there, sent] of [['after', []], ['before', ['m1: after']]] as const) {
		await openPage([mine('m1', 'before')]);
		await editMessage('hall', 'm1', 'after');
		await lose();
		expect(row('m1')).toMatchObject({ text: 'after', deliveryState: 'queued' });
		const next = await back();
		expect(edits(next)).toEqual([]);
		expect(row('m1')?.deliveryState).toBe('sending');
		next.receive('channel-messages', hall(mine('m1', there)));
		await settle();
		expect(edits(next)).toEqual([...sent]);
		expect(row('m1')).toMatchObject({ text: 'after' });
		expect(row('m1')?.deliveryState).toBeUndefined();
		says(next, 'after');
		await settle();
		expect(kept.size).toBe(0);
		expect(told()).toEqual([]);
	}
});

test('changed on another device meanwhile: that stays, and the words from here stand beside it', async () => {
	await openPage([mine('m1', 'before')]);
	await lose();
	await editMessage('hall', 'm1', 'from here');
	const line = await back();
	line.receive('channel-messages', hall(mine('m1', 'from my phone', { isEdited: true })));
	await settle();
	expect(edits(line)).toEqual([]);
	expect(row('m1')).toMatchObject({ text: 'from my phone', isEdited: true });
	expect(left()).toMatchObject({ words: 'from here', reason: 'The message was changed on another device meanwhile.' });
	expect(told()).toEqual([`${IN_HALL}The message was changed on another device meanwhile.`]);
});

test('words from another device while an edit still waits to leave: they stay, and the edit stands beside them. The late answer to an edit from here is none of those', async () => {
	await openPage([mine('m1', 'before')]);
	await editMessage('hall', 'm1', 'after');
	await lose();
	await editMessage('hall', 'm1', 'after all');
	const line = await back();
	says(line, 'after');
	expect([row('m1')?.text, left()]).toEqual(['after all', undefined]);
	says(line, 'from the phone');
	expect(row('m1')).toMatchObject({ text: 'from the phone' });
	expect(left()).toMatchObject({ words: 'after all', reason: ELSEWHERE });
	line.receive('channel-messages', hall(mine('m1', 'from the phone')));
	await settle();
	expect([edits(line), row('m1')?.text]).toEqual([[], 'from the phone']);
});

test('nobody knows how long the room keeps things, or nothing may be kept here: the newest edit takes the place of the last one on this device too', async () => {
	ROOMS[0].autoDeleteAfter = undefined;
	try {
		// The second time these are the words that stood there before.
		for (const [second, off] of [['after all', false], ['before', false], ['after all', true]] as const) {
			await openPage([mine('m1', 'before')]);
			await lose();
			await editMessage('hall', 'm1', 'after');
			expect(waiting()).toHaveLength(1);
			let line = await back();
			if (off) disableScope('corechat');
			await editMessage('hall', 'm1', second);
			await settle();
			expect([edits(line), kept.size]).toEqual([[`m1: ${second}`], 0]);
			says(line, second);
			await load({ hall: [mine('m1', second)] });
			line = await arrive();
			line.receive('channel-messages', hall(mine('m1', second)));
			await settle();
			expect([edits(line), left(), told(), row('m1')?.text]).toEqual([[], undefined, [], second]);
			enableScope('corechat');
		}
		// One that the server refused was not said there, so it is kept like any other that waits for its writer.
		const line = await openPage([mine('m1', 'before')]);
		await editMessage('hall', 'm1', 'after');
		await settle();
		expect(kept.size).toBe(0);
		refuses(line);
		await settle();
		await load({ hall: [mine('m1', 'before')] });
		await settle();
		expect(left()).toMatchObject({ words: 'after', reason: MUTED });
	} finally { delete ROOMS[0].autoDeleteAfter; enableScope('corechat'); }
});

test('written without a connection, also between two attempts to get one: it waits, over a reload too, for its room', async () => {
	await openPage([mine('m1', 'before')]);
	await lose();
	await silence();
	expect(await editMessage('hall', 'm1', 'after')).toBe(true);
	expect(row('m1')).toMatchObject({ text: 'after', deliveryState: 'queued' });
	expect(row('m1')?.deliveryError).toBeUndefined();
	await load({ attic: [], hall: [mine('m1', 'before')] });
	await settle();
	expect(row('m1')).toMatchObject({ text: 'after', deliveryState: 'queued' });
	const line = await arrive();
	expect(edits(line)).toEqual([]);
	line.receive('channel-messages', hall(mine('m1', 'before')));
	await settle();
	expect(edits(line)).toEqual(['m1: after']);
	says(line, 'after');
	await settle();
	expect(waiting()).toEqual([]);
	expect(row('m1')).toMatchObject({ text: 'after', isEdited: true });
	expect(row('m1')?.deliveryState).toBeUndefined();
});

test('a room nobody has open is fetched for the edit that waits there', async () => {
	await openPage();
	channelMessages.update((all) => ({ ...all, attic: [mine('a1', 'before')] }));
	await lose();
	await editMessage('attic', 'a1', 'after');
	const line = await back();
	await settle();
	expect(line.all('join-channel')).toContain('attic');
	line.receive('channel-messages', { channelId: 'attic', messages: [mine('a1', 'before')] });
	await settle();
	expect(edits(line)).toEqual(['a1: after']);
	refuses(line, 'muted', { messageId: 'a1' });
	expect(told()).toEqual([`Your edit in attic was not saved. ${MUTED}`]);
	// The room is gone when the page comes back: there is nothing the edit could go to.
	await openPage();
	await lose();
	channelMessages.update((all) => ({ ...all, cellar: [mine('c1', 'before')] }));
	await editMessage('cellar', 'c1', 'after');
	await back();
	await settle();
	expect(left('c1')).toMatchObject({ words: 'after', reason: "You can't write in this room." });
});

/** What the app asks for when a message is further back than what comes of its room, and the server's answer. */
const looks = (line: Line) => line.all('load-history').filter(({ requestId }) => String(requestId).startsWith('edit:'));
const found = (line: Line, ...messages: any[]) => line.receive('history-loaded', { channelId: 'hall', requestId: looks(line).at(-1).requestId, messages, hasMore: true, hasNewer: true });

test('written without a connection, to a message too old to be among the latest: it is looked up first, and goes out only when nobody has changed it since', async () => {
	for (const [now, sent, reason] of [
		['before', ['m1: after'], undefined],
		['from my phone', [], 'The message was changed on another device meanwhile.'],
		['after', [], undefined]
	] as const) {
		await openPage([mine('m1', 'before')]);
		await lose();
		await editMessage('hall', 'm1', 'after');
		const line = await back();
		line.receive('channel-messages', hall(mine('m9', 'much later')));
		line.receive('channel-messages', hall(mine('m9', 'much later')));
		expect(edits(line)).toEqual([]);
		expect(looks(line)).toMatchObject([{ channelId: 'hall', aroundMessageId: 'm1', limit: 1 }]);
		found(line, mine('m1', now));
		await settle();
		expect(edits(line)).toEqual([...sent]);
		expect(left()?.reason).toBe(reason);
		if (sent.length) says(line, 'after');
		await settle();
		expect(kept.size).toBe(reason ? 1 : 0);
	}
});

const notFound = (line: Line, code: string, error = 'English.') => line.receive('history-error', { channelId: 'hall', requestId: looks(line).at(-1).requestId, code, error });

test('the old message is not there any more, or an older server cannot look for it: the edit goes out as it is, and the answer to that decides', async () => {
	for (const answer of [(line: Line) => notFound(line, 'gone'), (line: Line) => found(line), (line: Line) => found(line, mine('m9', 'much later'))]) {
		await openPage([mine('m1', 'before')]);
		await lose();
		await editMessage('hall', 'm1', 'after');
		let line = await back();
		// The line goes in the middle of it: the next one is asked anew.
		line.receive('channel-messages', hall());
		await lose();
		line = await back();
		expect(looks(line)).toEqual([]);
		line.receive('channel-messages', hall());
		expect([looks(line).length, edits(line)]).toEqual([1, []]);
		answer(line);
		await until(() => edits(line).length > 0);
		await moment();
		expect([looks(line).length, edits(line)]).toEqual([1, ['m1: after']]);
	}
});

test('the server cannot say what an old message is now, or does not answer: the edit waits and the server is asked again, until it can', async () => {
	for (const answer of [(line: Line) => notFound(line, 'failed'), (line: Line) => notFound(line, 'denied', 'authentication required'), () => {}]) {
		await openPage([mine('m1', 'before')]);
		await lose();
		await editMessage('hall', 'm1', 'after');
		const line = await back();
		line.receive('channel-messages', hall());
		answer(line);
		await until(() => looks(line).length > 2);
		expect([edits(line), left(), waiting().length, told()]).toEqual([[], undefined, 1, []]);
		found(line, mine('m1', 'before'));
		await settle();
		expect(edits(line)).toEqual(['m1: after']);
	}
});

test('the server does not let this person look at an old message: the edit does not go out, and its writer has it back', async () => {
	await openPage([mine('m1', 'before')]);
	await lose();
	await editMessage('hall', 'm1', 'after');
	const line = await back();
	line.receive('channel-messages', hall());
	notFound(line, 'denied', 'access denied');
	await settle();
	expect([edits(line), left()]).toMatchObject([[], { words: 'after', reason: "You can't write in this room." }]);
});

test('“Show” leads to the message itself, which can stand far above what is on the screen', async () => {
	ROOMS.push({ id: 'dm-1-2', type: 'dm', name: 'dm', members: ['user-1', 'user-2'] });
	sealing.key = 0;
	try {
		for (const room of ['hall', 'dm-1-2']) {
			const line = await openPage();
			channelMessages.update((all) => ({ ...all, [room]: [mine('m1', 'before')] }));
			ledTo.length = 0;
			await editMessage(room, 'm1', 'after');
			refuses(line);
			toasts.snapshot().current!.onAction!();
			expect(ledTo).toEqual([[room, 'm1']]);
		}
	} finally { sealing.key = 1; ROOMS.pop(); }
});

test('a refusal that stands under a message on the screen is not said again over it', async () => {
	for (const [id, covered, said] of [['m1', false, 0], ['m1', true, 1], ['', false, 1]] as const) {
		Object.assign(drawn, { id, covered });
		const line = await openPage([mine('m1', 'before')]);
		await editMessage('hall', 'm1', 'after');
		refuses(line);
		await settle();
		expect([left()?.words, told().length]).toEqual(['after', said]);
	}
	Object.assign(drawn, { id: '', covered: false });
});

test('refused: the message is as it was, and the edit stays beside it until its writer has dealt with it', async () => {
	const line = await openPage([mine('m1', 'before')]);
	const view = historyRun('hall');
	openRun(view);
	await editMessage('hall', 'm1', 'after');
	refuses(line);
	await settle();
	closeRun(view);
	expect(row('m1')).toMatchObject({ text: 'before' });
	expect(row('m1')?.isEdited ?? row('m1')?.deliveryState).toBeUndefined();
	expect(told()).toEqual([NOT_SAVED + MUTED]);
	expect([...kept.values()]).toMatchObject([{ status: 'failed', reason: 'muted' }]);

	// The next day it is still there, nobody is told twice, and nothing sends it by itself.
	await load();
	const next = await arrive();
	next.receive('channel-messages', hall(mine('m1', 'before')));
	await settle();
	expect([edits(next), told()]).toEqual([[], []]);
	expect(left()).toMatchObject({ words: 'after', reason: MUTED, gone: false });

	let again = '';
	const acts = refusedEditActs(left(), (words) => { again = words; });
	acts.edit!();
	expect(again).toBe('after');
	expect(acts.copy).toBeFunction();
	expect(acts.tryAgain).toBeUndefined();
	acts.discard!();
	await settle();
	expect([left(), kept.size]).toEqual([undefined, 0]);
	expect(told()).toEqual(['Edit discarded.']);
	// Its writer did not mean that: it is back, and not only for as long as the page is open.
	toasts.snapshot().current!.onAction!();
	expect(left()).toMatchObject({ words: 'after', reason: MUTED });
	await settle();
	expect([...kept.values()]).toMatchObject([{ status: 'failed', reason: 'muted' }]);
	await load();
	await settle();
	expect(left()).toMatchObject({ words: 'after', reason: MUTED });

	// A new one takes its place.
	await editMessage('hall', 'm1', 'better');
	expect(left()).toBeUndefined();
	says(next, 'better');
	await settle();
	expect(kept.size).toBe(0);
});

test('two quick edits: each answer belongs to its own, and a refusal goes back to what the server has', async () => {
	let line = await openPage([mine('m1', 'before')]);
	const both = async () => { await editMessage('hall', 'm1', 'one'); await editMessage('hall', 'm1', 'two'); };
	await both();
	refuses(line);
	expect(row('m1')?.text).toBe('two');
	says(line, 'two');
	expect(row('m1')?.text).toBe('two');
	await settle();
	expect([told(), kept.size]).toEqual([[], 0]);

	line = await openPage([mine('m1', 'before')]);
	await both();
	says(line, 'one');
	expect(row('m1')?.text).toBe('two');
	refuses(line);
	expect(row('m1')).toMatchObject({ text: 'one', isEdited: true });
	expect(left()?.words).toBe('two');

	line = await openPage([mine('m1', 'before', { isEdited: true })]);
	await both();
	refuses(line);
	refuses(line);
	expect(row('m1')).toMatchObject({ text: 'before', isEdited: true });
	// Without a line only the last one is kept, and it still knows what was there before both.
	line = await openPage([mine('m1', 'before')]);
	await lose();
	await both();
	expect(waiting()).toMatchObject([{ payload: { newText: 'two' } }]);
	line = await back();
	line.receive('channel-messages', hall(mine('m1', 'before')));
	await settle();
	expect(edits(line)).toEqual(['m1: two']);
});

test('an answer that decides nothing, and one that means the whole room', async () => {
	const line = await openPage([mine('m1', 'before'), mine('m2', 'before')]);
	await editMessage('hall', 'm1', 'after');
	const joined = line.all('join-channel').length;
	refuses(line, 'safety_flag_unconfirmed');
	await settle();
	expect(line.all('join-channel').slice(joined)).toEqual(['hall']);
	line.receive('channel-messages', hall(mine('m1', 'after'), mine('m2', 'before')));
	expect(left()).toBeUndefined();
	await editMessage('hall', 'm1', 'once more');
	await editMessage('hall', 'm2', 'and this');
	line.receive('edit-error', { channelId: 'hall', error: 'Channel access denied' });
	expect([left(), left('m2')]).toMatchObject(['once more', 'and this'].map((words) => ({ words, reason: "You can't write in this room." })));
	expect(rows().map(({ text }) => text)).toEqual(['after', 'before']);
	// One of an earlier page, or of nobody: the server's sentence is shown as it is.
	const said: string[] = [];
	(globalThis as any).dispatchEvent = (event: CustomEvent) => { said.push(event.detail?.message); return true; };
	refuses(line, 'rank', { messageId: 'other' });
	expect(said).toEqual(['English.']);
});

test('the message goes while somebody corrects it: what they wrote is not lost with it', async () => {
	let line = await openPage([mine('m1', 'before'), mine('m2', 'before')]);
	const goes = (messageId: string) => line.receive('message-deleted', { channelId: 'hall', messageId });
	await editMessage('hall', 'm1', 'after');
	rememberTypedEdit('m2', 'only half wri');
	goes('m1');
	goes('m2');
	await settle();
	expect(rows()).toEqual([]);
	expect(left()).toMatchObject({ words: 'after', gone: true });
	expect(left('m2')).toMatchObject({ words: 'only half wri', gone: true });
	expect(told()[0]).toBe(`${IN_HALL}This message is not there any more.`);

	// Removed by its writer: they know.
	line = await openPage([mine('m1', 'before')]);
	await editMessage('hall', 'm1', 'after');
	rememberTypedEdit('m1', 'one more');
	await deleteMessage('hall', 'm1');
	goes('m1');
	await settle();
	expect([left(), typedEdit('m1'), kept.size, told()]).toEqual([undefined, undefined, 0, []]);
});

test('an edit that cannot be kept is refused while its words still stand in the field', async () => {
	const nothing = async (why: string) => {
		toasts.clear();
		expect(await editMessage('hall', 'm1', 'after')).toBe(false);
		expect(row('m1')).toMatchObject({ text: 'before' });
		expect(row('m1')?.deliveryState).toBeUndefined();
		expect(waiting()).toEqual([]);
		expect(told()).toEqual([NOT_SAVED + why]);
	};
	const line = await openPage([mine('m1', 'before')]);
	expect(await editMessage('hall', 'm1', 'x'.repeat(20_001))).toBe(false);
	expect(edits(line)).toEqual([]);
	expect(told()[0]).toStartWith(NOT_SAVED);
	await lose();
	device.full = true;
	await nothing('This device could not keep it for later.');
	device.full = false;
	disableScope('corechat');
	try { await nothing('There is no connection, and “Send chat messages later” is off in Settings › Storage.'); } finally { enableScope('corechat'); }
	ROOMS[0].autoDeleteAfter = 'live';
	try {
		await back();
		await lose();
		await nothing('There is no connection, and nothing said in a live room is kept for later.');
	} finally { delete ROOMS[0].autoDeleteAfter; }
	// The one before it waits on.
	await openPage([mine('m1', 'before')]);
	await lose();
	await editMessage('hall', 'm1', 'after');
	device.full = true;
	expect(await editMessage('hall', 'm1', 'after all')).toBe(false);
	expect(row('m1')).toMatchObject({ text: 'after', deliveryState: 'queued' });
	device.full = false;
	const next = await back();
	next.receive('channel-messages', hall(mine('m1', 'before')));
	expect(edits(next)).toEqual(['m1: after']);
});

test('with a line it goes out also where nothing is kept, and comes back to its writer when it is refused', async () => {
	const line = await openPage([mine('m1', 'before')]);
	device.full = true;
	expect(await editMessage('hall', 'm1', 'after')).toBe(true);
	expect(edits(line)).toEqual(['m1: after']);
	refuses(line);
	await settle();
	expect(left()).toMatchObject({ words: 'after', reason: MUTED });
	forgetRefusedEdit('m1');
	expect(left()).toBeUndefined();
});

test('the group changed while an edit waited: it is not sent, and says why', async () => {
	const trip = { id: 'group-1', type: 'group', name: 'Trip', ownerId: 'user-1', members: ['user-1', 'user-2'], membershipRevision: '1' };
	ROOMS.push(trip);
	try {
		await openPage();
		channelMessages.update((all) => ({ ...all, 'group-1': [mine('g1', 'before')] }));
		await lose();
		await editMessage('group-1', 'g1', 'after');
		Object.assign(trip, { members: ['user-1', 'user-2', 'user-3'], membershipRevision: '2' });
		const line = await back();
		line.receive('channel-messages', { channelId: 'group-1', messages: [mine('g1', 'before')] });
		await settle();
		expect(edits(line)).toEqual([]);
		expect(left('g1')).toMatchObject({ words: 'after', reason: 'Somebody joined or left this group while it waited. See who is here now, then try again.' });
		expect(told()).toHaveLength(1);
	} finally { ROOMS.pop(); }
});

test('what an earlier Wabi left behind without a reason stays out of the rooms, and another account sees nothing', async () => {
	await openPage([mine('m1', 'before')]);
	const authority = { realm: JSON.stringify([SERVER, '1']) };
	const old = { id: 'random', key: 'corechat:random', scopeId: 'corechat', type: 'edit-message', status: 'failed', error: 'x', createdAt: 1, authority, payload: { channelId: 'hall', messageId: 'm1', newText: 'old' } };
	kept.set(old.key, old);
	await load();
	await arrive();
	expect(left()).toBeUndefined();
	kept.clear();
	await openPage([mine('m1', 'before')]);
	await lose();
	await editMessage('hall', 'm1', 'after');
	rememberTypedEdit('m1', 'more');
	const token = getAuthToken()!;
	clearAuthSession();
	try {
		expect(groupMembership.realm()).toBeNull();
		await settle();
		expect([left(), typedEdit('m1')]).toEqual([undefined, undefined]);
	} finally { setAuthToken(token); hangUp(); }
});

test('done in another tab: it shows here too, and nobody is told twice', async () => {
	await openPage([mine('m1', 'before')]);
	await lose();
	await editMessage('hall', 'm1', 'after');
	const [[key, entry]] = [...kept];
	const otherTab = new BroadcastChannel('wabi-queue');
	kept.set(key, { ...entry, status: 'failed', reason: 'muted', error: MUTED });
	otherTab.postMessage(null);
	await moment(30);
	expect(row('m1')?.text).toBe('before');
	expect(left()).toMatchObject({ words: 'after', reason: MUTED });
	expect(told()).toEqual([]);
	kept.delete(key);
	otherTab.postMessage(null);
	await moment(30);
	expect(left()).toBeUndefined();
	otherTab.close();
});

test('written in another tab that has no connection: it goes out from here, as soon as the room has said what it has', async () => {
	const line = await openPage([mine('m1', 'before')]);
	line.receive('channel-messages', hall(mine('m1', 'before')));
	const joined = line.all('join-channel').length;
	const otherTab = new QueueManager();
	otherTab.onChange(() => {});
	await otherTab.keepEdit({ channelId: 'hall', messageId: 'm1', newText: 'after' }, ['before'], false);
	await until(() => line.all('join-channel').length > joined);
	expect([line.all('join-channel').length - joined, row('m1')?.text, edits(line)]).toEqual([1, 'after', []]);
	line.receive('channel-messages', hall(mine('m1', 'before')));
	expect(edits(line)).toEqual(['m1: after']);
	says(line, 'after');
	await settle();
	expect([row('m1')?.deliveryState, kept.size]).toEqual([undefined, 0]);
});

test('another tab has just sent an edit: this one leaves it alone, and sees to it when nobody waits for the answer any more', async () => {
	const line = await openPage([mine('m1', 'before')]);
	line.receive('channel-messages', hall(mine('m1', 'before')));
	const joined = () => line.all('join-channel').length;
	const before = joined();
	const otherTab = new QueueManager();
	otherTab.onChange(() => {});
	await otherTab.keepEdit({ channelId: 'hall', messageId: 'm1', newText: 'after' }, ['before'], true);
	await moment(30);
	expect([joined() - before, edits(line), row('m1')?.text]).toEqual([0, [], 'before']);
	// It was closed before it heard anything.
	for (const entry of kept.values()) entry.attemptedAt = Date.now() - PATIENT_RECEIPT_MS + 200;
	(getWabiDB() as any).queue.tell(false);
	await settle();
	expect(joined()).toBe(before);
	await until(() => joined() > before);
	line.receive('channel-messages', hall(mine('m1', 'before')));
	expect(edits(line)).toEqual(['m1: after']);
});

test('a sealed message: only its envelope goes out and is kept, with its photo and its answer inside', async () => {
	ROOMS.push({ id: 'dm-1-2', type: 'dm', name: 'dm', members: ['user-1', 'user-2'] });
	const photo = { fileUrl: '/api/uploads/cat.wabi', fileName: 'cat.jpg', fileSize: 5 };
	const inside = { type: 'file', files: [photo], replyTo: 'm0' };
	const envelope = (text: string) => seal({ text, ...inside });
	const there = (text: string) => ({ channelId: 'dm-1-2', messages: [mine('d1', envelope(text))] });
	try {
		let line = await openPage();
		line.receive('channel-messages', there('teh cat'));
		await settle();
		expect(row('d1', 'dm-1-2')).toMatchObject({ text: 'teh cat', ...inside });
		await editMessage('dm-1-2', 'd1', 'the cat');
		await settle();
		const [{ newText }] = line.all('edit-message');
		expect(JSON.parse(newText.slice(PAPER.length))).toMatchObject({ text: 'the cat', ...inside });
		expect(row('d1', 'dm-1-2')).toMatchObject({ text: 'the cat', ...inside });
		expect(JSON.stringify([...kept.values()].map(({ payload, was }) => [payload.newText, was]))).toBe(JSON.stringify([[newText, [envelope('teh cat')]]]));

		// The line drops, the page is loaded again: this device opens its own envelope, and it goes out as it is.
		await lose();
		await load({ 'dm-1-2': [mine('d1', envelope('teh cat'))] });
		await settle();
		expect(row('d1', 'dm-1-2')).toMatchObject({ text: 'the cat', deliveryState: 'queued', files: [photo] });
		line = await arrive();
		line.receive('channel-messages', there('teh cat'));
		await settle();
		expect(line.all('edit-message')).toEqual([{ channelId: 'dm-1-2', messageId: 'd1', newText }]);

		// Refused, because the keys changed meanwhile: it is sealed anew and goes out once more, and its writer sees nothing of that.
		const refusal = { messageId: 'd1', error: 'Encrypted conversation: messages must be encrypted' };
		sealing.key = 2;
		line.receive('edit-error', refusal);
		await settle();
		const [, again] = line.all('edit-message');
		expect(JSON.parse(again.newText.slice(PAPER.length))).toMatchObject({ text: 'the cat', ...inside, key: 2 });
		expect(row('d1', 'dm-1-2')).toMatchObject({ text: 'the cat', ...inside });
		expect(told()).toEqual([]);

		// Refused again: the message shows its old words and its photo, and the new words can be read beside it, after a reload too.
		line.receive('edit-error', refusal);
		await settle();
		expect(line.all('edit-message')).toHaveLength(2);
		expect(row('d1', 'dm-1-2')).toMatchObject({ text: 'teh cat', ...inside });
		expect((row('d1', 'dm-1-2') as any)[E2EE_READ].envelope).toBe(envelope('teh cat'));
		await load();
		line = await arrive();
		await settle();
		expect(left('d1')).toMatchObject({ words: 'the cat', newText: again.newText, reason: 'The encryption of this conversation changed meanwhile. Try again.' });
	} finally { ROOMS.pop(); sealing.key = 1; }
});

test('refused for its encryption: what was readable goes out sealed, a newer edit goes first, and in a group only the same people get it', async () => {
	const trip = { id: 'group-2', type: 'group', name: 'Trip', ownerId: 'user-1', members: ['user-1', 'user-2'], membershipRevision: '1' };
	ROOMS.push({ id: 'dm-1-2', type: 'dm', name: 'dm', members: ['user-1', 'user-2'] }, trip);
	const inside = (line: Line) => line.all('edit-message').map(({ newText }) => newText.startsWith(PAPER) ? JSON.parse(newText.slice(PAPER.length)).text : newText);
	const refusal = { messageId: 'd1', error: 'Encrypted conversation: messages must be encrypted' };
	const open = async (room: string) => {
		const line = await openPage();
		line.receive('channel-messages', { channelId: room, messages: [mine('d1', 'teh cat')] });
		await settle();
		return line;
	};
	try {
		sealing.key = 0;
		let line = await open('dm-1-2');
		await editMessage('dm-1-2', 'd1', 'the cat');
		sealing.key = 1;
		line.receive('edit-error', refusal);
		await settle();
		expect(line.all('edit-message').map(({ newText }) => newText.startsWith(PAPER))).toEqual([false, true]);
		expect([inside(line), forgotten]).toEqual([['the cat', 'the cat'], ['dm-1-2']]);
		says(line, line.all('edit-message')[1].newText, 'd1', 'dm-1-2');
		await settle();

		// While it is sealed anew, its writer corrects the message once more.
		await editMessage('dm-1-2', 'd1', 'the cta');
		sealing.meanwhile = () => editMessage('dm-1-2', 'd1', 'the big cat');
		line.receive('edit-error', refusal);
		await settle();
		expect(inside(line).slice(2)).toEqual(['the cta', 'the big cat']);
		expect(row('d1', 'dm-1-2')?.text).toBe('the big cat');

		for (const [now, goes] of [['1', true], ['2', false]] as const) {
			sealing.membershipRevision = '1';
			line = await open('group-2');
			await editMessage('group-2', 'd1', 'the cat');
			sealing.membershipRevision = now;
			line.receive('edit-error', refusal);
			await settle();
			expect(line.all('edit-message')).toHaveLength(goes ? 2 : 1);
			expect(told()).toHaveLength(goes ? 0 : 1);
			expect(row('d1', 'group-2')?.text).toBe(goes ? 'the cat' : 'teh cat');
		}
	} finally { ROOMS.splice(-2); Object.assign(sealing, { key: 1, membershipRevision: undefined }); }
});

test('arrow up on a message that waits takes that one back instead', async () => {
	const { sendMessage } = await import('./messageStore');
	await openPage([mine('m1', 'before')]);
	await lose();
	await sendMessage('hall', 'not gone yet');
	expect(await editMessage('hall', rows()[1].id, 'x')).toBe(false);
	expect(told()).toEqual(['This message has not arrived yet. Save it again in a moment.']);
	expect(unsentActs('hall', rows()[1])?.edit).toBeFunction();
});

const DINNER = 'Hey, vote:\n```poll\nWhat do we eat?\n- Soup\n- Bread\none answer\n```';
const VOTED = { '0031-FE0F-20E3': ['user-9'] };
test('once somebody has voted, no editor changes the answers of a poll', async () => {
	const line = await openPage([mine('m1', DINNER, { reactions: VOTED })]);
	for (const next of [DINNER.replace('Soup\n- Bread', 'Bread\n- Soup'), DINNER.replace('- Bread', '- Bread\n- Cake'), DINNER.replace('one answer', 'several answers'), 'Never mind']) {
		expect(await editMessage('hall', 'm1', next)).toBe(false);
		expect(told()).toEqual([en.delivery.poll_locked]);
		toasts.clear();
	}
	expect([edits(line), row('m1')?.text]).toEqual([[], DINNER]);
	// The question, the end and the words around it are not what people voted for.
	const next = DINNER.replace('Hey', 'Hello').replace('eat?', 'cook?').replace('one answer', 'one answer\nends: 2027-01-04T20:00Z');
	expect(await editMessage('hall', 'm1', next)).toBe(true);
	expect(edits(line)).toEqual([`m1: ${next}`]);
});

test('without a vote the answers may change, and numbers that people put there before are no votes for a poll that comes later', async () => {
	const line = await openPage([mine('m1', DINNER, { reactions: { '1F44D': ['user-9'] } }), mine('m2', 'Soup?', { reactions: VOTED })]);
	expect(await editMessage('hall', 'm1', DINNER.replace('Soup', 'Stew'))).toBe(true);
	expect(await editMessage('hall', 'm2', DINNER)).toBe(false);
	expect(told()).toEqual([en.delivery.poll_votes_there]);
	expect(edits(line)).toHaveLength(1);
});

test('the lock holds for a poll far back, which only the view has that has read back', async () => {
	const line = await openPage();
	const key = historyRun('hall');
	openRun(key);
	channelMessages.set({ hall: [mine('m9', 'the latest')], [key]: [mine('m1', DINNER, { reactions: VOTED })] });
	expect(await editMessage('hall', 'm1', DINNER.replace('Soup', 'Stew'))).toBe(false);
	expect(edits(line)).toEqual([]);
	closeRun(key);
});

const STEW = DINNER.replace('Soup', 'Stew');
/** A poll in the hall, changed without a line. Nobody had voted yet. */
async function changedWithoutLine(to: string): Promise<Line> {
	await openPage([mine('m1', DINNER)]);
	await lose();
	expect(await editMessage('hall', 'm1', to)).toBe(true);
	return back();
}
const LOCKED = { words: STEW, reason: en.delivery.poll_locked };

test('somebody votes while a change of the answers waits for the line: it does not go out, and its writer has it back', async () => {
	const line = await changedWithoutLine(STEW);
	// That somebody voted is first heard together with the room.
	line.receive('channel-messages', hall(mine('m1', DINNER, { reactions: VOTED })));
	await settle();
	expect(edits(line)).toEqual([]);
	expect(row('m1')).toMatchObject({ text: DINNER, reactions: VOTED });
	expect(row('m1')?.deliveryState).toBeUndefined();
	expect(left()).toMatchObject(LOCKED);
	expect(told()).toEqual([IN_HALL + en.delivery.poll_locked]);
	// It is still there after a reload, and says why.
	expect([...kept.values()]).toMatchObject([{ status: 'failed', reason: 'poll_locked', payload: { newText: STEW } }]);
	await load();
	await arrive();
	await settle();
	expect(left()).toMatchObject(LOCKED);
});

test('what may change under votes goes out also after a wait, and so does any change of a poll without one', async () => {
	const question = DINNER.replace('eat?', 'cook?');
	for (const [next, reactions] of [[question, VOTED], [STEW, { '1F44D': ['user-9'] }], [STEW, { '0031-FE0F-20E3': [] }]] as const) {
		const line = await changedWithoutLine(next);
		line.receive('channel-messages', hall(mine('m1', DINNER, { reactions })));
		await settle();
		expect([edits(line), left()]).toEqual([[`m1: ${next}`], undefined]);
	}
});

test('a poll too far back for the latest messages: the votes come with the answer to the question about it', async () => {
	for (const voted of [false, true]) {
		const line = await changedWithoutLine(STEW);
		line.receive('channel-messages', hall(mine('m9', 'much later')));
		found(line, mine('m1', DINNER, voted ? { reactions: VOTED } : {}));
		await settle();
		expect(edits(line)).toEqual(voted ? [] : [`m1: ${STEW}`]);
		if (voted) expect(left()).toMatchObject(LOCKED);
	}
});

test('refused already while the device was still writing it down: it stays beside its message', async () => {
	await openPage([mine('m1', DINNER)]);
	await lose();
	let written = () => {};
	device.late = new Promise<void>((done) => { written = done; });
	const saving = editMessage('hall', 'm1', STEW);
	await settle();
	const line = await back();
	line.receive('channel-messages', hall(mine('m1', DINNER, { reactions: VOTED })));
	written();
	await saving;
	await settle();
	expect(edits(line)).toEqual([]);
	expect(left()).toMatchObject(LOCKED);
});

test('the server says that somebody has voted: in the words of this person, and the edit is not lost', async () => {
	const line = await openPage([mine('m1', DINNER)]);
	await editMessage('hall', 'm1', STEW);
	refuses(line, 'poll_locked');
	expect([row('m1')?.text, left()]).toMatchObject([DINNER, LOCKED]);
});

test('a private chat: somebody votes while the change of a poll is sealed anew, or while its envelope waits', async () => {
	ROOMS.push({ id: 'dm-1-2', type: 'dm', name: 'dm', members: ['user-1', 'user-2'] });
	const votes = (line: Line) => line.receive('emoji-reaction-added', { channelId: 'dm-1-2', messageId: 'd1', userId: 2, emojiId: '0031-FE0F-20E3' });
	const envelope = seal({ text: DINNER, type: 'text' });
	const there = (text: string, more = {}) => ({ channelId: 'dm-1-2', messages: [mine('d1', text, more)] });
	try {
		// The server asks for an envelope: what it refused goes out once more by itself.
		for (const voted of [false, true]) {
			sealing.key = 0;
			const line = await openPage();
			line.receive('channel-messages', there(DINNER));
			await settle();
			await editMessage('dm-1-2', 'd1', STEW);
			sealing.key = 1;
			sealing.meanwhile = () => voted && votes(line);
			line.receive('edit-error', { messageId: 'd1', error: 'Encrypted conversation: messages must be encrypted' });
			await settle();
			expect(line.all('edit-message')).toHaveLength(voted ? 1 : 2);
			expect(left('d1')).toEqual(voted ? expect.objectContaining(LOCKED) : undefined);
			expect(row('d1', 'dm-1-2')?.text).toBe(voted ? DINNER : STEW);
		}

		// Somebody votes while the first envelope is being made: the words stay in the field they were written in.
		let line = await openPage();
		line.receive('channel-messages', there(envelope));
		await settle();
		sealing.meanwhile = () => votes(line);
		expect(await editMessage('dm-1-2', 'd1', STEW)).toBe(false);
		expect([line.all('edit-message'), told()]).toEqual([[], [en.delivery.poll_locked]]);

		// The page was loaded again since. This device has only envelopes then, of the poll and of the change.
		for (const [next, far, goes] of [[STEW, false, 0], [STEW, true, 0], [DINNER.replace('eat?', 'cook?'), false, 1], [DINNER.replace('eat?', 'cook?'), true, 1]] as const) {
			line = await openPage();
			line.receive('channel-messages', there(envelope));
			await settle();
			await lose();
			await editMessage('dm-1-2', 'd1', next);
			await load();
			line = await arrive();
			if (far) {
				line.receive('channel-messages', { channelId: 'dm-1-2', messages: [mine('d9', 'much later')] });
				await settle();
				line.receive('history-loaded', { channelId: 'dm-1-2', requestId: looks(line).at(-1).requestId, messages: [mine('d1', envelope, { reactions: VOTED })] });
			} else line.receive('channel-messages', there(envelope, { reactions: VOTED }));
			await settle();
			expect(line.all('edit-message')).toHaveLength(goes);
			expect(left('d1')).toEqual(goes ? undefined : expect.objectContaining(LOCKED));
		}
	} finally { ROOMS.pop(); Object.assign(sealing, { key: 1, meanwhile: null }); }
});
