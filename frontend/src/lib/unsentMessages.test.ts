import { expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { arrive, back, channelMessages, device, kept, load, lose, mine, moment, openPage, ROOMS, row, rows, settle, sockets, toasts, told, until, waiting } from '../../test/lineFixture';

const { sendMessage } = await import('./messageStore');
const { messageDeliveries } = await import('./messageDelivery');
const { askingAgain } = await import('./channelStore');
const { editMessage, refusedEdits } = await import('./messageEdits');
const { editRefusalText, sendRefusalText } = await import('./limitRefusal');
const { composerHandoff, takeComposerHandoff } = await import('./composerHandoff');
const { editUnsent, lastWritten, unsentActs } = await import('./unsentActions');
const { startUnsentMessages } = await import('./unsentNotice');
const { patience, takeUnsent, unsentMessages, unsentRow, waitingMessages } = await import('./unsentMessages');
const { latestStored } = await import('./historyWindow');
const { disableScope, enableScope, getScopeState } = await import('./wabidb/scopes/registry');
const { getWabiDB } = await import('./wabidb');
patience.ask = patience.late = 0;

type Sent = { channelId: string; clientMessageId: string };
/** What the server says about a message. */
const taken = ({ channelId, clientMessageId }: Sent, messageId = 'm1') => ({ channelId, clientMessageId, messageId, timestamp: Date.now() });
const refused = ({ channelId, clientMessageId }: Sent, more = {}) => ({ channelId, clientMessageId, code: 'muted', outcome: 'rejected', error: 'Muted.', ...more });
const hall = (...messages: any[]) => ({ channelId: 'hall', messages });
const texts = () => rows().map((message) => message.text);
const NOT_KNOWN = { deliveryState: 'sending', deliveryOutcome: 'unknown' };
const MAYBE_LOST = { deliveryState: 'failed', deliveryOutcome: 'unknown' };

test('the line goes while a waiting message is about to leave: it waits on, and leaves once', async () => {
	await openPage();
	await lose();
	await sendMessage('hall', 'hello');
	expect(rows()).toMatchObject([{ text: 'hello', deliveryState: 'queued' }]);
	device.during = () => { device.during = null; sockets.at(-1)!.connected = false; };
	expect((await back()).all('message')).toEqual([]);
	expect(waiting().map((entry) => entry.attemptedAt)).toEqual([undefined]);
	expect(rows()).toMatchObject([{ text: 'hello', deliveryState: 'queued' }]);
	await lose();
	const line = await back();
	expect(line.all('message')).toMatchObject([{ channelId: 'hall', text: 'hello' }]);
	line.receive('message-accepted', taken(line.all('message')[0]));
	await settle();
	expect(row('m1')?.deliveryState).toBeUndefined();
	expect(kept.size).toBe(0);
});

test('a waiting message is refused after the page was loaded again: its writer is told, and it stands in its room with the reason', async () => {
	await openPage();
	await lose();
	await sendMessage('hall', 'hello');
	await load();
	expect(waiting()).toHaveLength(1);
	const line = await arrive();
	expect(line.all('message')).toHaveLength(1);
	line.receive('message-error', refused(line.all('message')[0]));
	await settle();
	expect(told()).toEqual(['Not sent to hall: You are muted here.']);
	line.receive('channel-messages', hall(mine('m0', 'earlier')));
	expect(rows()).toMatchObject([{ text: 'earlier' }, { text: 'hello', deliveryState: 'failed', deliveryOutcome: 'rejected', deliveryError: 'Not sent: You are muted here.' }]);
	// Still there the next day, and nothing sends it by itself.
	await load();
	const next = await arrive();
	next.receive('channel-messages', hall());
	expect(next.all('message')).toEqual([]);
	expect(rows()).toMatchObject([{ text: 'hello', deliveryError: 'Not sent: You are muted here.' }]);
	expect(told()).toEqual([]);
});

test('what was not sent stands at the end of the room, whatever comes after it', async () => {
	const line = await openPage([mine('m0', 'earlier')]);
	const others = (id: string, text: string) => line.receive('message', { channelId: 'hall', message: mine(id, text, { user: 'kai', userId: 'user-2', senderStableId: 'user-2' }) });
	await sendMessage('hall', 'soup');
	line.receive('message-error', refused(line.all('message')[0]));
	await settle();
	others('m1', 'bread');
	expect(texts()).toEqual(['earlier', 'bread', 'soup']);
	await sendMessage('hall', 'cheese');
	others('m2', 'wine');
	expect(texts()).toEqual(['earlier', 'bread', 'wine', 'soup', 'cheese']);
	// In the order of the server, which had the wine first. The soup goes on waiting for its writer.
	line.receive('message-accepted', taken(line.all('message')[1], 'm3'));
	await settle();
	expect(texts()).toEqual(['earlier', 'bread', 'wine', 'cheese', 'soup']);
	expect(latestStored(rows())?.id).toBe('m3');
});

test('no answer in time is no verdict: nothing is offered while the line stands, and the answer still counts', async () => {
	const line = await openPage();
	await sendMessage('hall', 'hello');
	const [sent] = line.all('message');
	messageDeliveries.unconfirm(line);
	expect(rows()).toMatchObject([{ text: 'hello', ...NOT_KNOWN }]);
	expect(unsentActs('hall', rows()[0])).toBeNull();
	line.receive('message-accepted', taken(sent));
	await settle();
	expect(rows()).toHaveLength(1);
	expect(row('m1')?.deliveryState ?? row('m1')?.deliveryOutcome).toBeUndefined();
	expect(kept.size).toBe(0);
});

test('the server cannot say either: the room is asked once, and only then its writer decides', async () => {
	const line = await openPage();
	await sendMessage('hall', 'hello');
	const joined = line.all('join-channel').length;
	line.receive('message-error', refused(line.all('message')[0], { code: 'persistence_unconfirmed', outcome: 'unknown' }));
	await settle();
	expect(rows()).toMatchObject([NOT_KNOWN]);
	await moment();
	expect(line.all('join-channel').slice(joined)).toEqual(['hall']);
	line.receive('channel-messages', hall());
	expect(rows()).toMatchObject([NOT_KNOWN]);
	await moment();
	expect(rows()).toMatchObject([{ text: 'hello', ...MAYBE_LOST }]);
	expect(unsentActs('hall', rows()[0])?.tryAgain).toBeFunction();
	expect(told()).toEqual(['Your message to hall may not have arrived.']);
});

test('the line is cut before the answer: what the room has is there, the rest is not sent again by itself', async () => {
	const line = await openPage();
	await sendMessage('hall', 'arrived');
	await sendMessage('hall', 'lost');
	const [arrived] = line.all('message');
	await lose();
	expect(rows()).toMatchObject([NOT_KNOWN, NOT_KNOWN]);
	const next = await back();
	next.receive('channel-messages', hall(mine('m1', 'arrived', { clientMessageId: arrived.clientMessageId })));
	await moment();
	expect(next.all('message')).toEqual([]);
	expect(rows()).toMatchObject([{ id: 'm1', text: 'arrived' }, { text: 'lost', ...MAYBE_LOST }]);
	expect(row('m1')?.deliveryState).toBeUndefined();
	expect([...kept.values()]).toMatchObject([{ status: 'failed', payload: { text: 'lost' } }]);
	// The old line brought it after all, only late.
	const [, late] = line.all('message');
	next.receive('message', { channelId: 'hall', message: mine('m2', 'lost', { clientMessageId: late.clientMessageId }) });
	await settle();
	expect(rows().map(({ id }) => id)).toEqual(['m1', 'm2']);
	expect(row('m2')?.deliveryState).toBeUndefined();
	expect(kept.size).toBe(0);
});

test('the room is here with a message before this device has written down that it was sent: nothing of it stays', async () => {
	const line = await openPage();
	let written!: () => void;
	device.slow = new Promise((done) => { written = done; });
	await sendMessage('hall', 'hello');
	const [{ clientMessageId }] = line.all('message') as Sent[];
	await lose();
	(await back()).receive('channel-messages', hall(mine('m1', 'hello', { clientMessageId })));
	await settle();
	written();
	await settle();
	expect(rows()).toMatchObject([{ id: 'm1', text: 'hello' }]);
	expect(kept.size).toBe(0);
});

test('the page is loaded again before the answer came: the message is found, or its writer is asked', async () => {
	const line = await openPage();
	await sendMessage('hall', 'arrived');
	await sendMessage('attic', 'lost');
	const [arrived] = line.all('message');
	await load();
	const next = await arrive();
	await moment();
	expect(next.all('message')).toEqual([]);
	// The hall comes by itself, the attic only because something is open there.
	expect([...next.all('join-channel')].sort()).toEqual(['attic', 'hall']);
	next.receive('channel-messages', hall(mine('m1', 'arrived', { clientMessageId: arrived.clientMessageId })));
	next.receive('channel-messages', { channelId: 'attic', messages: [] });
	await moment();
	expect(rows()).toMatchObject([{ id: 'm1', text: 'arrived' }]);
	expect(rows('attic')).toMatchObject([{ text: 'lost', ...MAYBE_LOST }]);
	expect(told()).toEqual(['Your message to attic may not have arrived.']);
});

test('a room nobody has open is asked for until the server gets to it. When it does not open, the writer decides', async () => {
	const answers = fetch, { first } = askingAgain;
	let replies: number[] = [];
	globalThis.fetch = (async (input: string, init?: RequestInit) => {
		const status = String(input).endsWith('/attic/join') ? replies.shift() : undefined;
		return status ? Response.json({ error: 'English.' }, { status }) : answers(input, init);
	}) as typeof fetch;
	askingAgain.first = 1;
	try {
		for (const [refusals, joins] of [[[503, 429, 401], 1], [[503, 403], 0]] as const) {
			await openPage();
			await sendMessage('attic', 'hello');
			await lose();
			channelMessages.update((all) => ({ ...all, attic: [mine('a1', 'before'), ...all.attic] }));
			await editMessage('attic', 'a1', 'after');
			replies = [...refusals];
			const line = await back();
			await until(() => !replies.length && line.all('join-channel').filter((room) => room === 'attic').length === joins);
			await settle();
			expect(line.all('join-channel').filter((room) => room === 'attic')).toHaveLength(joins);
			if (joins) line.receive('channel-messages', { channelId: 'attic', messages: [mine('a1', 'before')] });
			await moment();
			expect(line.all('edit-message')).toHaveLength(joins);
			expect(get(refusedEdits).a1?.reason).toBe(joins ? undefined : "You can't write in this room.");
			expect(rows('attic').at(-1)).toMatchObject({ text: 'hello', ...MAYBE_LOST });
			expect(told()).toContain('Your message to attic may not have arrived.');
		}
	} finally { globalThis.fetch = answers; askingAgain.first = first; }
});

test('a server that was started anew has forgotten the names messages had here: the same words at that time are the message', async () => {
	await openPage([mine('m0', 'again', { clientMessageId: 'optimistic:hall:1:a' })]);
	await sendMessage('hall', 'again');
	await sendMessage('hall', 'again');
	await lose();
	const next = await back();
	next.receive('channel-messages', hall(mine('m0', 'again'), mine('m1', 'again')));
	await moment();
	expect(rows()).toMatchObject([{ id: 'm0' }, { id: 'm1' }, { text: 'again', ...MAYBE_LOST }]);
	expect(rows()).toHaveLength(3);
	expect([...kept.values()]).toHaveLength(1);
});

test('the same words from long after the last try are another message', async () => {
	await openPage();
	await sendMessage('hall', 'ok');
	await lose();
	const line = await back();
	line.receive('channel-messages', hall());
	await moment();
	expect(rows()).toMatchObject([{ text: 'ok', ...MAYBE_LOST }]);
	line.receive('channel-messages', hall(mine('m1', 'ok', { timestamp: Date.now() + 3 * 60 * 60_000 })));
	expect(rows()).toMatchObject([{ id: 'm1' }, { text: 'ok', ...MAYBE_LOST }]);
	expect(kept.size).toBe(1);
	line.receive('channel-messages', hall(mine('m2', 'ok')));
	await settle();
	expect(rows()).toMatchObject([{ id: 'm2' }]);
	expect(kept.size).toBe(0);
});

test('somebody clears the room: what was not sent is no history, and stays', async () => {
	const line = await openPage([mine('m0', 'earlier')]);
	await sendMessage('hall', 'hello');
	line.receive('message-error', refused(line.all('message')[0]));
	await settle();
	line.receive('channel-messages-cleared', { channelId: 'hall' });
	expect(rows()).toMatchObject([{ text: 'hello', deliveryState: 'failed', deliveryError: 'Not sent: You are muted here.' }]);
});

test('the server does not give the room that could tell: its writer decides. When that may pass, it is asked again', async () => {
	const line = await openPage();
	const asked = () => line.all('join-channel').filter((room) => room === 'hall').length;
	for (const [error, again, state] of [['Messages could not be loaded', 1, NOT_KNOWN], ['access denied', 0, MAYBE_LOST]] as const) {
		channelMessages.set({ hall: [] });
		await sendMessage('hall', 'hello');
		messageDeliveries.unconfirm(line);
		await moment();
		const before = asked();
		line.receive('join-error', { channelId: 'hall', error });
		await settle();
		expect(rows()).toMatchObject([state]);
		await moment();
		expect(asked() - before).toBe(again);
		kept.clear();
	}
});

test('whoever leaves the app leaves nothing behind that is counted on', async () => {
	await openPage();
	await lose();
	await sendMessage('hall', 'hello');
	await settle();
	expect(get(waitingMessages)).toBe(1);
	startUnsentMessages()();
	expect([get(waitingMessages), kept.size]).toEqual([0, 1]);
});

test('the group changed while a message waited: it stays with the reason, and goes out when its writer says so', async () => {
	const trip = { id: 'group-1', type: 'group', name: 'Trip', ownerId: 'user-1', members: ['user-1', 'user-2'], membershipRevision: '1' };
	ROOMS.push(trip);
	try {
		await openPage();
		channelMessages.update((state) => ({ ...state, 'group-1': [] }));
		await lose();
		await sendMessage('group-1', 'see you at eight');
		Object.assign(trip, { members: ['user-1', 'user-2', 'user-3'], membershipRevision: '2' });
		const line = await back();
		expect(line.all('message')).toEqual([]);
		const [left] = rows('group-1');
		expect(left).toMatchObject({ text: 'see you at eight', deliveryState: 'failed', deliveryError: sendRefusalText({ code: 'group_changed' }) });
		unsentActs('group-1', left)!.tryAgain!();
		await moment();
		expect(line.all('message')).toMatchObject([{ channelId: 'group-1', text: 'see you at eight' }]);
		expect(rows('group-1')).toHaveLength(1);
		expect(kept.size).toBe(1);
	} finally { ROOMS.pop(); }
});

test('once more is a new message with the same content. A second press sends nothing, and nothing is left of the old one', async () => {
	const line = await openPage([mine('m0', 'question')]);
	const entities = [{ kind: 'channel', start: 0, end: 5, targetId: 'attic', label: 'attic' }];
	await sendMessage('hall', 'attic, of course', 'text', { replyTo: 'm0', isSpoiler: true, entities });
	line.receive('message-error', refused(line.all('message')[0]));
	await settle();
	const acts = unsentActs('hall', rows()[1])!;
	acts.tryAgain!();
	acts.tryAgain!();
	await moment();
	const [first, second] = line.all('message');
	expect(line.all('message')).toHaveLength(2);
	expect(second.clientMessageId).not.toBe(first.clientMessageId);
	expect(second).toEqual({ ...first, clientMessageId: second.clientMessageId });
	expect(rows()).toMatchObject([{ id: 'm0' }, { replyTo: 'm0', isSpoiler: true, entities, deliveryState: 'sending' }]);
	expect([...kept.keys()]).toEqual([`corechat:${second.clientMessageId}`]);
});

test('while it is being looked up how it can go once more, nobody can take it back: it goes', async () => {
	const dm = 'dm-1-2';
	ROOMS.push({ id: dm, type: 'dm', name: 'dm', members: ['user-1', 'user-2'] });
	const answers = fetch;
	try {
		const line = await openPage();
		channelMessages.update((all) => ({ ...all, [dm]: [] }));
		await sendMessage(dm, 'hello');
		line.receive('message-error', refused(line.all('message')[0]));
		await settle();
		const [before] = rows(dm);
		expect(before).toMatchObject({ text: 'hello', deliveryState: 'failed' });
		toasts.clear();
		let goOn!: () => void;
		const held = new Promise<void>((done) => { goOn = done; });
		globalThis.fetch = (async (input: string, init?: RequestInit) => {
			if (String(input).includes('/api/e2ee/')) await held;
			return answers(input, init);
		}) as typeof fetch;
		unsentActs(dm, before)!.tryAgain!();
		await settle();
		expect(line.all('message')).toHaveLength(1);
		expect(rows(dm)).toMatchObject([{ text: 'hello', deliveryState: 'sending' }]);
		expect(rows(dm)[0].deliveryError).toBeUndefined();
		expect(unsentActs(dm, rows(dm)[0])).toBeNull();
		// Pressed in the moment before the buttons were gone.
		unsentActs(dm, before)!.remove!();
		await editUnsent(dm, before, () => { throw new Error('nothing comes back'); });
		await settle();
		expect(told()).toEqual(['It is on its way already.']);
		goOn();
		await until(() => line.all('message').length > 1);
		await settle();
		expect(line.all('message')).toHaveLength(2);
		expect(rows(dm)).toMatchObject([{ text: 'hello', deliveryState: 'sending' }]);
	} finally { globalThis.fetch = answers; ROOMS.pop(); }
});

test('two quick presses are one', async () => {
	const line = await openPage();
	const refuse = async (text: string) => {
		await sendMessage('hall', text);
		line.receive('message-error', refused(line.all('message').at(-1)));
		await settle();
		toasts.clear();
		return rows().at(-1)!;
	};
	const words: string[] = [];
	const soup = await refuse('soup');
	const into = (_room: string, text: string) => Boolean(words.push(text));
	await Promise.all([editUnsent('hall', soup, into), editUnsent('hall', soup, into)]);
	// And one more, from a place that has not noticed yet.
	await editUnsent('hall', soup, into);
	expect([words, rows(), told()]).toEqual([['soup'], [], []]);

	const acts = unsentActs('hall', await refuse('bread'))!;
	acts.remove!();
	acts.remove!();
	await settle();
	expect([rows(), told()]).toEqual([[], ['Message removed.']]);
	toasts.snapshot().current!.onAction!();
	await settle();
	expect(rows()).toMatchObject([{ text: 'bread', deliveryState: 'failed' }]);
	expect(kept.size).toBe(1);
});

test('the Up key opens the last message that is in the room. One that was not sent comes first only when it was written later, and when its words can go back into the box', () => {
	const at = (id: string, timestamp: number, more = {}) => mine(id, id, { timestamp, ...more });
	const notSent = { deliveryState: 'failed', deliveryOutcome: 'rejected' };
	const words = (timestamp: number) => at('optimistic:words', timestamp, notSent);
	const photo = at('optimistic:photo', 40, { ...notSent, fileUrl: '/api/uploads/cat.png' });
	const sent = at('m1', 20);
	const opens = (...own: any[]) => { const last = lastWritten('hall', own); return last && [last.row.id, Boolean(last.edit)]; };
	expect(opens(sent, photo)).toEqual(['m1', false]);
	expect(opens(sent, words(10))).toEqual(['m1', false]);
	expect(opens(sent, words(30))).toEqual(['optimistic:words', true]);
	expect(opens(sent, words(30), photo)).toEqual(['optimistic:words', true]);
	expect(opens(sent, at('optimistic:going', 50, { deliveryState: 'sending' }))).toEqual(['optimistic:going', false]);
	expect(opens({ ...sent, deliveryState: 'queued' }, photo)).toEqual(['m1', false]);
	expect([opens(photo), opens()]).toEqual([null, null]);
});

test('when it cannot go once more either, it stays as it was', async () => {
	const line = await openPage();
	await sendMessage('hall', 'hello');
	line.receive('message-error', refused(line.all('message')[0]));
	await settle();
	await lose();
	device.full = true;
	unsentActs('hall', rows()[0])!.tryAgain!();
	await moment();
	expect(rows()).toMatchObject([{ text: 'hello', deliveryState: 'failed', deliveryError: 'Not sent: You are muted here.' }]);
	expect(kept.size).toBe(1);
	expect(told().at(-1)).toBe('Not sent: This device could not keep it for later.');
	// And the button works again.
	device.full = false;
	unsentActs('hall', rows()[0])!.tryAgain!();
	await moment();
	expect(rows()).toMatchObject([{ text: 'hello', deliveryState: 'queued' }]);
	expect(kept.size).toBe(1);
});

test('it can go back into another field than the message box, and waits on when that one has no room', async () => {
	await openPage();
	await lose();
	await sendMessage('hall', 'hello');
	await editUnsent('hall', rows()[0], () => false);
	await settle();
	expect(rows()).toMatchObject([{ text: 'hello', deliveryState: 'queued' }]);
	expect(waiting()).toHaveLength(1);
	const taken: string[] = [];
	await editUnsent('hall', rows()[0], (_room, words) => Boolean(taken.push(words)));
	expect(taken).toEqual(['hello']);
	expect(rows()).toEqual([]);
	expect(kept.size).toBe(0);
});

test('taken back into the message box with what it answered. Without a box that can take it, it stays', async () => {
	await openPage([mine('m0', 'question')]);
	await lose();
	await sendMessage('hall', 'anser', 'text', { replyTo: 'm0' });
	await editUnsent('hall', rows()[1]);
	await settle();
	expect(rows()).toMatchObject([{ id: 'm0' }, { text: 'anser', deliveryState: 'queued' }]);
	expect(waiting()).toHaveLength(1);

	const inTheBox: unknown[] = [];
	const box = composerHandoff.subscribe((item) => { if (item) inTheBox.push([takeComposerHandoff(item.id, 'hall'), item.returned?.replyTo]); });
	await editUnsent('hall', rows()[1]);
	box();
	expect(inTheBox).toEqual([['anser', 'm0']]);
	expect(texts()).toEqual(['question']);
	expect(kept.size).toBe(0);
	expect(get(composerHandoff)).toBeNull();
	expect((await back()).all('message')).toEqual([]);
});

test('this device cannot get at it: it stays, and nobody claims that it is gone', async () => {
	const line = await openPage();
	await sendMessage('hall', 'hello');
	line.receive('message-error', refused(line.all('message')[0]));
	await settle();
	// The refusal itself.
	toasts.clear();
	for (const act of ['remove', 'edit'] as const) {
		device.stuck = [...kept.keys()][0];
		unsentActs('hall', rows()[0])![act]!();
		await settle();
		expect(rows()).toMatchObject([{ text: 'hello', deliveryState: 'failed' }]);
		expect(told()).toEqual(['That did not work, so the message stays here. Try again.']);
		toasts.clear();
	}
	device.stuck = null;
	unsentActs('hall', rows()[0])!.remove!();
	await settle();
	expect([rows(), kept.size, told()]).toEqual([[], 0, ['Message removed.']]);
});

test('removed, and put back while there is still time', async () => {
	await openPage();
	await lose();
	await sendMessage('hall', 'hello');
	const putBack = await takeUnsent('hall', rows()[0]);
	expect(rows()).toEqual([]);
	expect(kept.size).toBe(0);
	putBack!();
	await settle();
	expect(rows()).toMatchObject([{ text: 'hello', deliveryState: 'queued' }]);
	const line = await back();
	expect(line.all('message')).toHaveLength(1);
	// It has left: now it cannot be held any more.
	expect(await takeUnsent('hall', { ...rows()[0], deliveryState: 'queued' })).toBeNull();
	expect(rows()).toHaveLength(1);
});

test('put back while there is a line: it leaves at once', async () => {
	await openPage();
	await lose();
	await sendMessage('hall', 'hello');
	const putBack = await takeUnsent('hall', rows()[0]);
	const line = await back();
	expect(line.all('message')).toEqual([]);
	putBack!();
	await settle();
	expect(line.all('message')).toMatchObject([{ channelId: 'hall', text: 'hello' }]);
	expect(rows()).toMatchObject([{ text: 'hello', deliveryState: 'sending' }]);
});

test('what was done in another tab shows here too', async () => {
	await openPage();
	await lose();
	await sendMessage('hall', 'hello');
	const [[key, entry]] = [...kept];
	const otherTab = new BroadcastChannel('wabi-queue');
	kept.set(key, { ...entry, status: 'failed', attemptedAt: 1, deliveryOutcome: 'rejected', reason: 'muted', error: 'Not sent: Muted.' });
	otherTab.postMessage(null);
	await moment(30);
	expect(rows()).toMatchObject([{ text: 'hello', deliveryState: 'failed', deliveryError: 'Not sent: You are muted here.' }]);
	expect(told()).toEqual([]);
	kept.delete(key);
	otherTab.postMessage(null);
	await moment(30);
	expect(rows()).toEqual([]);
	otherTab.close();
});

test('nothing said in a live room is ever written down, with a connection or without', async () => {
	ROOMS.push({ id: 'campfire', type: 'text', name: 'campfire', autoDeleteAfter: 'live' });
	try {
		const line = await openPage();
		await sendMessage('campfire', 'pass the marshmallows');
		await settle();
		expect(line.all('message')).toHaveLength(1);
		expect(kept.size).toBe(0);
		await lose();
		expect(await sendMessage('campfire', 'anybody here?')).toEqual({ ok: false, reason: 'no_socket', told: true });
		expect(rows('campfire').map(({ text }) => text)).not.toContain('anybody here?');
		channelMessages.update((all) => ({ ...all, campfire: [mine('live_1', 'pass the salt')] }));
		expect(await editMessage('campfire', 'live_1', 'pass the sugar')).toBe(false);
		expect(rows('campfire').map(({ text }) => text)).toEqual(['pass the salt']);
		expect(kept.size).toBe(0);
		expect(told()).toEqual([sendRefusalText({ code: 'live_offline' })!, editRefusalText({ code: 'live_offline' })!]);
	} finally { ROOMS.pop(); }
});

test('nobody knows how long a room keeps its messages, so it may be a live one: what is on its way there is not written down, what waits for a connection is', async () => {
	ROOMS.push({ id: 'shed', type: 'text', name: 'shed', autoDeleteAfter: undefined });
	try {
		const line = await openPage([mine('m1', 'old words')]);
		await sendMessage('shed', 'on its way');
		await settle();
		expect([line.all('message').length, kept.size, get(unsentMessages).length]).toEqual([1, 0, 1]);
		channelMessages.update((all) => ({ ...all, shed: [mine('m2', 'old words')] }));
		expect(await editMessage('shed', 'm2', 'new words')).toBe(true);
		await settle();
		expect([line.all('edit-message').length, kept.size]).toEqual([1, 0]);
		await lose();
		expect(await sendMessage('shed', 'for later')).toMatchObject({ ok: true, queuedOffline: true });
		expect([...kept.values()].map(({ payload }) => payload.text)).toEqual(['for later']);
	} finally { ROOMS.pop(); }
});

test('nobody knows how long a room keeps things, and the server refuses a message there: now it is written down, and outlives the page. Never from a live room', async () => {
	for (const lifetime of [undefined, 'live']) {
		ROOMS.push({ id: 'shed', type: 'text', name: 'shed', autoDeleteAfter: lifetime });
		try {
			const line = await openPage();
			await sendMessage('shed', 'pass the salt');
			await settle();
			expect(kept.size).toBe(0);
			line.receive('message-error', refused(line.all('message')[0]));
			await settle();
			expect(rows('shed')).toMatchObject([{ text: 'pass the salt', deliveryState: 'failed' }]);
			await load({ shed: [] });
			expect(rows('shed')).toMatchObject(lifetime ? [] : [{ text: 'pass the salt', deliveryState: 'failed', deliveryOutcome: 'rejected', deliveryError: 'Not sent: You are muted here.' }]);
			expect(kept.size).toBe(lifetime ? 0 : 1);
		} finally { ROOMS.pop(); }
	}
});

test('it is just being written down: it is listed once, and whoever removes it in that moment leaves nothing on the device', async () => {
	ROOMS.push({ id: 'shed', type: 'text', name: 'shed', autoDeleteAfter: undefined });
	let letGo = () => {};
	try {
		const line = await openPage();
		channelMessages.update((all) => ({ ...all, shed: [] }));
		await sendMessage('shed', 'pass the salt');
		await settle();
		device.late = new Promise((go) => { letGo = go; });
		line.receive('message-error', refused(line.all('message')[0]));
		await settle();
		(getWabiDB() as any).queue.tell(false);
		await settle();
		expect([kept.size, get(unsentMessages).length]).toEqual([1, 1]);
		unsentActs('shed', rows('shed')[0])!.remove!();
		await settle();
		letGo();
		await settle();
		expect([kept.size, get(unsentMessages), rows('shed')]).toEqual([0, [], []]);
	} finally { letGo(); device.late = null; ROOMS.pop(); }
});

test('whoever turned sending later off has nothing kept, and is told why a message does not go. The same when nothing says that it is on', async () => {
	ROOMS.push({ id: 'campfire', type: 'text', name: 'campfire', autoDeleteAfter: 'live' });
	try {
		for (const enabled of [false, undefined]) {
			const line = await openPage();
			Object.assign(getScopeState('corechat')!, { enabled });
			await sendMessage('hall', 'hello');
			await sendMessage('campfire', 'pass the salt');
			await settle();
			expect(line.all('message')).toHaveLength(2);
			await lose();
			expect(await sendMessage('hall', 'and this?')).toEqual({ ok: false, reason: 'no_socket', told: true });
			expect([kept.size, get(unsentMessages).length]).toEqual([0, 0]);
			expect(told()).toEqual([sendRefusalText({ code: 'later_off' })!]);
		}
	} finally { enableScope('corechat'); ROOMS.pop(); }
});

test('nothing is kept for whoever turned that off, and nobody has the room open: what was not sent, or may not have arrived, is told all the same, once', async () => {
	try {
		const line = await openPage();
		Object.assign(getScopeState('corechat')!, { enabled: false });
		await sendMessage('attic', 'one');
		line.receive('message-error', refused(line.all('message')[0]));
		await settle();
		expect(told()).toEqual(['Not sent to attic: You are muted here.']);
		await sendMessage('attic', 'two');
		line.receive('message-error', refused(line.all('message')[1], { code: 'persistence_unconfirmed', outcome: 'unknown' }));
		await moment();
		line.receive('channel-messages', { channelId: 'attic', messages: [] });
		await moment();
		line.receive('channel-messages', { channelId: 'attic', messages: [] });
		await moment();
		expect(told()).toEqual(['Not sent to attic: You are muted here.', 'Your message to attic may not have arrived.']);
		expect(kept.size).toBe(0);
	} finally { enableScope('corechat'); }
});

test('what waits is counted and can be read outside its room; one on its way does not count as waiting', async () => {
	await openPage();
	await sendMessage('hall', 'on its way');
	await settle();
	expect(get(waitingMessages)).toBe(0);
	await lose();
	await sendMessage('hall', 'one');
	await sendMessage('attic', 'two', 'text', { replyTo: 'm0' });
	await settle();
	expect(get(waitingMessages)).toBe(2);
	const [, , last] = get(unsentMessages);
	expect(await unsentRow(last)).toMatchObject({ text: 'two', replyTo: 'm0', deliveryState: 'queued', userId: 'user-1' });
	await load();
	expect(get(waitingMessages)).toBe(2);
	await arrive();
	expect(get(waitingMessages)).toBe(0);
});

test('a device that can keep nothing: no row that looks as if it waited, and its writer knows', async () => {
	await openPage();
	await lose();
	device.full = true;
	expect(await sendMessage('hall', 'hello')).toEqual({ ok: false, reason: 'queue_failed', told: true });
	expect(rows()).toEqual([]);
	expect(told()).toEqual(['Not sent: This device could not keep it for later.']);
});

test('what goes out over a live line stays on the device until the server has it, and holds nothing up', async () => {
	const line = await openPage();
	await sendMessage('hall', 'hello');
	const [sent] = line.all('message');
	await settle();
	const [entry] = [...kept.values()];
	expect(entry).toMatchObject({ status: 'pending', payload: { text: 'hello' } });
	expect(entry.attemptedAt).toBeNumber();
	line.receive('message-accepted', taken(sent));
	await settle();
	expect(kept.size).toBe(0);
	device.full = true;
	expect(await sendMessage('hall', 'and again')).toMatchObject({ ok: true });
	expect(line.all('message')).toHaveLength(2);
	expect(told()).toEqual([]);
});
