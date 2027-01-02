/** A message whose answer never came goes again by itself, to a server that posts it only once. */
import { beforeEach, expect, mock, setSystemTime, test } from 'bun:test';
import { get } from 'svelte/store';
import { arrive, back, channelMessages, device, greet, kept, load, lose, ME, mine, moment, openPage, reach, ROOMS, row, rows, server, SERVER, settle, sockets, told, until, waiting } from '../../../test/lineFixture';

/** Conversations that are encrypted by now. */
let sealed: string[] = [];
const realE2ee = await import('../e2ee');
mock.module('../e2ee', () => ({ ...realE2ee, standing: (channelId: string) => sealed.includes(channelId) ? 'sealed' : 'readable', encryptMessageForChannel: async () => null }));

const { clearAuthSession, setAuthToken, setStoredDbUserId } = await import('../authSession');
const { askingAgain } = await import('../channelStore');
const { messageDeliveries, PATIENT_RECEIPT_MS } = await import('../messageDelivery');
const { deleteMessage, sendMessage } = await import('../messageStore');
const { getWabiDB } = await import('./index');
const { QueueManager } = await import('./queue/manager');
const { patience, unsentMessages, waitingMessages } = await import('../unsentMessages');
patience.ask = patience.late = 0;

type Line = Awaited<ReturnType<typeof openPage>>;
type Sent = { channelId: string; clientMessageId: string; text: string };
const sent = (line: Line): Sent[] => line.all('message');
const texts = (line: Line) => sent(line).map(({ text }) => text);
const takes = (line: Line, { channelId, clientMessageId } = sent(line)[0], messageId = 'm1') =>
	line.receive('message-accepted', { channelId, clientMessageId, messageId, timestamp: Date.now() });
const NOBODY_KNOWS = { deliveryState: 'failed', deliveryOutcome: 'unknown' };
/** Another tab of the same browser. */
const otherTab = () => { const tab = new QueueManager(); tab.onChange(() => {}); return tab; };
const FROM_THERE = { channelId: 'hall', text: 'from there', type: 'text' as const, clientMessageId: 'optimistic:hall:1:there' };
const CAMPFIRE = { id: 'campfire', type: 'text', name: 'campfire', autoDeleteAfter: 'live' };
beforeEach(() => { server.run = 'one'; sealed = []; ROOMS.splice(2); });

test('a server that knows repeats gets the same message once more, and nobody sees anything but that it is on its way', async () => {
	const line = await openPage();
	const states = new Set<unknown>();
	const stop = channelMessages.subscribe((all) => all.hall?.forEach((message) => states.add(message.deliveryState)));
	await sendMessage('hall', 'hello', 'text', { replyTo: 'm0' });
	await lose();
	expect(get(waitingMessages)).toBe(1);
	const next = await back();
	expect(sent(next)).toEqual(sent(line));
	expect(get(waitingMessages)).toBe(0);
	takes(next);
	await settle();
	expect(rows()).toMatchObject([{ id: 'm1', text: 'hello', replyTo: 'm0' }]);
	expect(row('m1')?.deliveryState).toBeUndefined();
	expect([kept.size, told()]).toEqual([0, []]);
	expect(states).not.toContain('failed');
	stop();
});

test('the room comes back with it before the answer does: it stands there once, under its name', async () => {
	await openPage();
	await sendMessage('hall', 'hello');
	await lose();
	// Started anew, the server has forgotten the names messages had here.
	server.run = 'two';
	const line = await back();
	line.receive('channel-messages', { channelId: 'hall', messages: [mine('m1', 'hello')] });
	await moment();
	takes(line);
	await settle();
	expect(rows()).toMatchObject([{ id: 'm1', text: 'hello', clientMessageId: sent(line)[0].clientMessageId }]);
	expect([rows().length, kept.size]).toEqual([1, 0]);
});

test('others have written since: one that was there the first time stands before them, as in the room itself', async () => {
	const line = await openPage([mine('m0', 'earlier')]);
	await sendMessage('hall', 'hello');
	const first = Date.now();
	await lose();
	const next = await back();
	expect(sent(next)).toEqual(sent(line));
	const KAI = { user: 'kai', userId: 'user-2', senderStableId: 'user-2' };
	next.receive('message', { channelId: 'hall', message: mine('m2', 'who is there?', { ...KAI, timestamp: first + 5_000 }) });
	await sendMessage('hall', 'me');
	const shown = () => rows().map(({ text }) => text);
	expect(shown()).toEqual(['earlier', 'who is there?', 'hello', 'me']);
	next.receive('message-accepted', { ...sent(next)[0], messageId: 'm1', timestamp: first });
	await settle();
	expect(shown()).toEqual(['earlier', 'hello', 'who is there?', 'me']);
	expect(row('m1')?.deliveryState).toBeUndefined();
});

test('to an older server, or when it went to an older one, it does not go again: its room is asked, and its writer decides', async () => {
	for (const [before, after] of [['one', undefined], [undefined, 'two']]) {
		server.run = before;
		await openPage();
		await sendMessage('hall', 'hello');
		await lose();
		server.run = after;
		const line = await back();
		expect(texts(line)).toEqual([]);
		line.receive('channel-messages', { channelId: 'hall', messages: [] });
		await moment();
		expect(texts(line)).toEqual([]);
		expect(rows()).toMatchObject([{ text: 'hello', ...NOBODY_KNOWS }]);
		expect(kept.size).toBe(1);
	}
});

test('until the server has said what it can do, everything waits, also after the page was loaded again. Then it goes in the order it was written', async () => {
	await openPage();
	await sendMessage('hall', 'first');
	await sendMessage('attic', 'second');
	await lose();
	await sendMessage('hall', 'third');
	// An earlier Wabi wrote one down only when its answer did not come.
	for (const entry of waiting()) if (entry.attemptedAt) entry.createdAt = Date.now() + 5_000;
	await load();
	const line = await reach();
	expect(texts(line)).toEqual([]);
	expect(waiting().map(({ attemptedAt }) => attemptedAt !== undefined)).toEqual([true, true, false]);
	await greet(line);
	expect(texts(line)).toEqual(['first', 'second', 'third']);
	expect(waiting().map(({ sentTo }) => sentTo)).toEqual(['one', 'one', 'one']);
});

test('one that left before the server had said what it can do goes again all the same', async () => {
	kept.clear();
	await load({ hall: [] });
	const line = await reach();
	await sendMessage('hall', 'early');
	expect(texts(line)).toEqual(['early']);
	await greet(line);
	expect(texts(line)).toEqual(['early']);
	await lose();
	expect(texts(await back())).toEqual(['early']);
});

test('the line stands, and the server cannot say what became of it: once more over the same line, then the room is asked', async () => {
	const line = await openPage();
	await sendMessage('hall', 'hello');
	const joined = line.all('join-channel').length;
	const { channelId, clientMessageId } = sent(line)[0];
	const nobodyKnows = () => line.receive('message-error', { channelId, clientMessageId, code: 'persistence_unconfirmed', outcome: 'unknown', error: 'English.' });
	nobodyKnows();
	await settle();
	expect(sent(line).map((message) => message.clientMessageId)).toEqual([clientMessageId, clientMessageId]);
	nobodyKnows();
	await moment();
	expect(sent(line)).toHaveLength(2);
	expect(line.all('join-channel').slice(joined)).toEqual(['hall']);
	line.receive('channel-messages', { channelId: 'hall', messages: [] });
	await moment();
	expect(rows()).toMatchObject([{ text: 'hello', ...NOBODY_KNOWS }]);
	expect([sent(line).length, kept.size]).toEqual([2, 1]);
});

test('it went a second time and is refused: the first may be there all the same, so nobody claims that it was not sent, and nothing new goes out', async () => {
	for (const [code, there] of [['rate_limited', false], ['e2ee_required', false], ['muted', true]] as const) {
		await openPage();
		await sendMessage('hall', 'hello');
		await lose();
		const line = await back();
		const { channelId, clientMessageId } = sent(line)[0];
		line.receive('message-error', { channelId, clientMessageId, code, outcome: 'rejected', error: 'English.' });
		await settle();
		expect(row(clientMessageId)).toMatchObject({ deliveryState: 'sending', deliveryOutcome: 'unknown' });
		await moment();
		line.receive('channel-messages', { channelId: 'hall', messages: there ? [mine('m1', 'hello', { clientMessageId })] : [] });
		await moment();
		if (there) expect([row('m1')?.deliveryState, kept.size]).toEqual([undefined, 0]);
		else expect(rows()).toMatchObject([{ text: 'hello', ...NOBODY_KNOWS }]);
		expect([texts(line), told()]).toEqual([['hello'], there ? [] : ['Your message to hall may not have arrived.']]);
	}
});

test('the second answer does not come either while the line stands: its room is asked, also when nobody has it open', async () => {
	await openPage();
	await sendMessage('attic', 'hello');
	await lose();
	// Loaded again, the page has no rows of the attic.
	await load({ hall: [] });
	const line = await arrive();
	expect(texts(line)).toEqual(['hello']);
	// The time for an answer is over.
	messageDeliveries.unconfirm(line, sent(line)[0]);
	await moment();
	expect(line.all('join-channel')).toContain('attic');
	line.receive('channel-messages', { channelId: 'attic', messages: [] });
	await moment();
	expect(texts(line)).toEqual(['hello']);
	expect(get(unsentMessages)).toMatchObject([{ status: 'failed', deliveryOutcome: 'unknown' }]);
});

test('another tab sent it and was closed: once nobody waits for the answer any more, this one sends it again', async () => {
	await openPage();
	await sendMessage('hall', 'hello');
	await settle();
	const [entry] = [...kept.values()];
	const line = await openPage();
	kept.set(entry.key, { ...entry, attemptedAt: Date.now() - PATIENT_RECEIPT_MS + 60 });
	(getWabiDB() as any).queue.tell(false);
	await settle();
	expect(texts(line)).toEqual([]);
	await moment(120);
	expect(texts(line)).toEqual(['hello']);
	takes(line);
	await settle();
	expect([rows().map(({ id }) => id), kept.size]).toEqual([['m1'], 0]);
});

test('another tab has just sent it and waits for the answer: this one leaves it alone for as long as that takes', async () => {
	await openPage();
	await otherTab().noteAttempt(FROM_THERE, 'one', true);
	await until(() => rows().length > 0);
	expect(rows()).toMatchObject([{ text: 'from there', deliveryState: 'sending' }]);
	await lose();
	expect(texts(await back())).toEqual([]);
	for (const entry of kept.values()) entry.attemptedAt -= PATIENT_RECEIPT_MS;
	await lose();
	expect(texts(await back())).toEqual(['from there']);
});

test('another tab hears that the server has a message: it stands here too then, under the name it has there', async () => {
	await openPage();
	const tab = otherTab();
	await tab.noteAttempt(FROM_THERE, 'one', true);
	await until(() => rows().length > 0);
	await tab.settleMessageReceipt('hall', FROM_THERE.clientMessageId, waiting()[0].authority.realm, { status: 'synced', as: { messageId: 'm1', timestamp: 5 } });
	await until(() => row('m1') !== undefined);
	await moment();
	expect(rows()).toMatchObject([{ id: 'm1', text: 'from there', timestamp: 5 }]);
	expect([row('m1')?.deliveryState, kept.size]).toEqual([undefined, 0]);
});

test('this tab hears from the server of a message that another one sent. It passes on what the message is called there, or a tab without a connection would lose it', async () => {
	const heard: unknown[] = [];
	const news = new BroadcastChannel('wabi-queue');
	news.onmessage = ({ data }) => { if (data?.accepted) heard.push(data.accepted); };
	try {
		const there = mine('m1', FROM_THERE.text, { clientMessageId: FROM_THERE.clientMessageId });
		for (const [event, answer] of [
			['message', { channelId: 'hall', message: there }],
			['channel-messages', { channelId: 'hall', messages: [there] }],
			// Started anew, the server has forgotten the names messages had here.
			['channel-messages', { channelId: 'hall', messages: [{ ...there, clientMessageId: undefined }] }]
		] as const) {
			const line = await openPage();
			await otherTab().noteAttempt(FROM_THERE, 'one', true);
			await until(() => rows().length > 0);
			heard.length = 0;
			line.receive(event, answer);
			await until(() => heard.length > 0);
			expect(heard).toMatchObject([{ channelId: 'hall', clientMessageId: FROM_THERE.clientMessageId, messageId: 'm1', timestamp: there.timestamp }]);
			expect([rows().map(({ id }) => id), kept.size]).toEqual([['m1'], 0]);
		}
	} finally { news.close(); }
});

test('two tabs get their connection back at once: one sends what waits in a room, and what comes after it waits for its answer, or for a while. Other rooms do not', async () => {
	for (const answers of [true, false]) {
		await openPage();
		await lose();
		for (const [room, text] of [['hall', 'first'], ['hall', 'second'], ['attic', 'elsewhere']]) await sendMessage(room, text);
		const [first] = waiting();
		const tab = otherTab() as any;
		// The other one is faster.
		device.during = () => { device.during = null; kept.set(first.key, { ...first, attemptedAt: Date.now(), sentTo: 'one', kept: true }); };
		const line = await back();
		expect(texts(line)).toEqual(['elsewhere']);
		tab.changed({ left: first.id });
		await moment();
		expect(texts(line)).toEqual(['elsewhere']);
		if (answers) await tab.settleMessageReceipt('hall', first.id, first.authority.realm, { status: 'synced', as: { messageId: 'm1', timestamp: 5 } });
		else { kept.get(first.key).attemptedAt -= 15_000; tab.changed(); }
		await until(() => texts(line).length > 1);
		expect(texts(line)).toEqual(['elsewhere', 'second']);
	}
});

test('this device has no space left to write down that a message leaves: it leaves all the same, once, and is settled by its answer', async () => {
	await openPage();
	await lose();
	for (const [room, text] of [['hall', 'first'], ['hall', 'second'], ['attic', 'elsewhere']]) await sendMessage(room, text);
	device.full = true;
	const line = await back();
	expect(texts(line)).toEqual(['first', 'second', 'elsewhere']);
	takes(line);
	await settle();
	expect(rows()).toMatchObject([{ id: 'm1', text: 'first' }, { text: 'second', deliveryState: 'sending' }]);
	expect(get(unsentMessages).map(({ payload }) => (payload as Sent).text)).toEqual(['second', 'elsewhere']);
	expect(texts(line)).toHaveLength(3);
	// The page is loaded again before the answer: nothing is lost with it, and the server knows the names.
	await load();
	const next = await arrive();
	expect(sent(next)).toEqual(sent(line).slice(1));
	for (const message of sent(next)) takes(next, message, `${message.text}_1`);
	await settle();
	expect([kept.size, get(unsentMessages).length]).toEqual([0, 0]);
});

for (const full of ['before it left', 'while it was on its way']) test(`no space left either to write down that the server refused it, and that since ${full}: it stays with the reason, and nothing sends it again by itself`, async () => {
	let line = await openPage();
	if (full === 'before it left') await lose();
	await sendMessage('hall', 'hello');
	await settle();
	device.full = true;
	if (full === 'before it left') line = await back();
	line.receive('message-error', { ...sent(line)[0], code: 'muted', outcome: 'rejected', error: 'English.' });
	await settle();
	const refused = { text: 'hello', deliveryState: 'failed', deliveryOutcome: 'rejected', deliveryError: 'Not sent: You are muted here.' };
	expect(rows()).toMatchObject([refused]);
	await lose();
	const next = await back();
	await moment();
	expect(sent(next)).toEqual([]);
	expect(rows()).toMatchObject([refused]);
	await getWabiDB()!.takeMessage('hall', sent(line)[0].clientMessageId);
	expect(kept.size).toBe(0);
});

test('one that this device cannot get at holds up its own room and nothing else', async () => {
	await openPage([mine('m0', 'regretted')]);
	await lose();
	for (const [room, text] of [['hall', 'first'], ['hall', 'second'], ['attic', 'elsewhere']]) await sendMessage(room, text);
	await deleteMessage('hall', 'm0');
	device.stuck = waiting()[0].key;
	const line = await back();
	expect(texts(line)).toEqual(['elsewhere']);
	expect(line.all('delete-message')).toEqual([{ channelId: 'hall', messageId: 'm0' }]);
	expect(rows()).toMatchObject([{ text: 'first', deliveryState: 'queued' }, { text: 'second', deliveryState: 'queued' }]);
	device.stuck = null;
	(getWabiDB() as any).queue.tell(false);
	await settle();
	expect(texts(line)).toEqual(['elsewhere', 'first', 'second']);
});

test('two tabs send one again at the same moment: one of them does, and what comes after it waits for that', async () => {
	await openPage();
	await sendMessage('hall', 'hello');
	await lose();
	await sendMessage('hall', 'after it');
	const [first] = waiting();
	device.during = () => { device.during = null; kept.set(first.key, { ...first, again: Date.now() }); };
	const line = await back();
	(getWabiDB() as any).queue.tell(false);
	await moment();
	expect(texts(line)).toEqual([]);
	await otherTab().settleMessageReceipt('hall', first.id, first.authority.realm, { status: 'synced' });
	(getWabiDB() as any).queue.tell(false);
	await until(() => texts(line).length > 0);
	expect(texts(line)).toEqual(['after it']);
});

test('written in another tab that has no connection: this one has, and sends it, once', async () => {
	const line = await openPage();
	await otherTab().enqueue({ scopeId: 'corechat', type: 'send-message', payload: FROM_THERE });
	await until(() => sent(line).length > 0);
	await moment();
	expect(texts(line)).toEqual(['from there']);
	expect(rows()).toMatchObject([{ text: 'from there', deliveryState: 'sending' }]);
});

test('what is written before the server has said what it can do comes after what still has to leave there. Other rooms do not wait for that', async () => {
	for (const withALine of [false, true]) {
		await openPage();
		if (!withALine) await lose();
		await sendMessage('hall', 'first');
		await settle();
		await load({ hall: [] });
		const line = await reach();
		await sendMessage('hall', 'second');
		await sendMessage('attic', 'elsewhere');
		expect(texts(line)).toEqual(['elsewhere']);
		await greet(line);
		expect(texts(line)).toEqual(['elsewhere', 'first', 'second']);
		expect(rows().map(({ text }) => text)).toEqual(['first', 'second']);
	}
});

test('it cannot be kept here to come after the others: it leaves at once, better out of turn than not at all', async () => {
	await openPage();
	await lose();
	await sendMessage('hall', 'first');
	await load({ hall: [] });
	const line = await reach();
	device.full = true;
	expect(await sendMessage('hall', 'second')).toMatchObject({ ok: true });
	expect([texts(line), told()]).toEqual([['second'], []]);
	device.full = false;
	await greet(line);
	expect(texts(line)).toEqual(['second', 'first']);
});

test('the server posted two messages under one name: both stand here, and a late answer changes neither', async () => {
	const line = await openPage();
	for (const id of ['m1', 'm2']) line.receive('message', { channelId: 'hall', message: mine(id, id, { clientMessageId: 'one name' }) });
	takes(line, { channelId: 'hall', clientMessageId: 'one name', text: '' }, 'm2');
	await settle();
	expect(rows().map(({ id, text }) => [id, text])).toEqual([['m1', 'm1'], ['m2', 'm2']]);
});

test('said in a live room that keeps its messages by now: it never goes there again by itself', async () => {
	for (const said of ['live', undefined]) {
		ROOMS.splice(2, 1, { ...CAMPFIRE, autoDeleteAfter: said });
		await openPage();
		await sendMessage('campfire', 'pass the salt');
		await lose();
		ROOMS[2].autoDeleteAfter = '7d';
		const line = await back();
		await moment();
		line.receive('channel-messages', { channelId: 'campfire', messages: [] });
		await moment();
		expect([texts(line), kept.size]).toEqual([[], 0]);
		expect(rows('campfire')).toMatchObject([{ text: 'pass the salt', ...NOBODY_KNOWS }]);
	}
});

test('a room that is live by now, or of which nobody knows: only the run of the server that had it gets it again', async () => {
	for (const now of ['live', undefined]) for (const run of ['one', 'two']) {
		server.run = 'one';
		ROOMS.splice(2, 1, { ...CAMPFIRE, autoDeleteAfter: null });
		await openPage();
		await sendMessage('campfire', 'pass the salt');
		await lose();
		ROOMS[2].autoDeleteAfter = now;
		server.run = run;
		expect(texts(await back())).toEqual(run === 'one' ? ['pass the salt'] : []);
	}
});

test('its room was set to Live while a file waited, or was on its way: the server would keep it there, so it does not go. Words do', async () => {
	for (const wasSent of [false, true]) {
		ROOMS.splice(2, 1, { ...CAMPFIRE, autoDeleteAfter: null });
		await openPage();
		if (!wasSent) await lose();
		await sendMessage('campfire', 'the plan', 'file', { fileUrl: '/uploads/plan.pdf', fileName: 'plan.pdf' });
		await sendMessage('campfire', 'only words');
		if (wasSent) await lose();
		ROOMS[2].autoDeleteAfter = 'live';
		expect([wasSent, texts(await back())]).toEqual([wasSent, ['only words']]);
		await moment();
		expect([...kept.values()].filter(({ status }) => status === 'failed').map(({ payload, reason }) => [payload.text, reason]))
			.toEqual([['the plan', wasSent ? 'unconfirmed' : 'live_no_files']]);
		expect(told()).toEqual([wasSent ? 'Your message to campfire may not have arrived.'
			: 'Not sent to campfire: Nothing said in a live room is saved, but the server would keep the file.']);
	}
	// That is heard while this device is writing down that the file leaves.
	ROOMS.splice(2, 1, { ...CAMPFIRE, autoDeleteAfter: null });
	await openPage();
	await lose();
	await sendMessage('campfire', 'the plan', 'file', { fileUrl: '/uploads/plan.pdf', fileName: 'plan.pdf' });
	device.during = () => { device.during = null; sockets.at(-1)!.receive('channel-updated', { channelId: 'campfire', autoDeleteAfter: 'live' }); };
	expect(texts(await back())).toEqual([]);
	expect([...kept.values()]).toMatchObject([{ status: 'failed', reason: 'live_no_files' }]);
});

test('the group changed since, or the chat is encrypted by now: it does not go again, and nobody claims that it did not arrive', async () => {
	const trip = { id: 'group-1', type: 'group', name: 'Trip', ownerId: 'user-1', members: ['user-1', 'user-2'], membershipRevision: '1' };
	const chat = { id: 'dm-1-2', type: 'dm', name: 'dm', members: ['user-1', 'user-2'] };
	for (const room of [trip, chat]) {
		ROOMS.splice(2, 1, room);
		sealed = [];
		const line = await openPage();
		await sendMessage(room.id, 'see you at eight');
		expect(texts(line)).toEqual(['see you at eight']);
		await lose();
		Object.assign(trip, { members: ['user-1', 'user-2', 'user-3'], membershipRevision: '2' });
		sealed = [chat.id];
		const next = await back();
		expect(texts(next)).toEqual([]);
		next.receive('channel-messages', { channelId: room.id, messages: [] });
		await moment();
		expect(texts(next)).toEqual([]);
		expect(rows(room.id)).toMatchObject([{ text: 'see you at eight', ...NOBODY_KNOWS }]);
	}
});

test('whoever signs out takes nothing along: at the next sign-in nothing goes again by itself', async () => {
	ROOMS.push(CAMPFIRE);
	await openPage();
	await sendMessage('hall', 'hello');
	await sendMessage('campfire', 'pass the salt');
	await lose();
	expect(get(unsentMessages)).toHaveLength(2);
	// Somebody else is signed in there, in another tab.
	const theirs = { ...waiting()[0], id: 'theirs', key: 'corechat:theirs', authority: { realm: JSON.stringify([SERVER, '2']) } };
	kept.set(theirs.key, theirs);
	clearAuthSession();
	await settle();
	expect(kept.get(theirs.key).sentTo).toBe('one');
	kept.delete(theirs.key);
	setAuthToken(`header.${btoa(JSON.stringify({ sub: String(ME), exp: 4102444800 }))}.fixture`, SERVER);
	setStoredDbUserId(ME);
	expect([...kept.values()]).toMatchObject([{ payload: { text: 'hello' } }]);
	expect([...kept.values()][0].sentTo).toBeUndefined();
	await load();
	expect(texts(await greet(await reach()))).toEqual([]);
	expect(get(unsentMessages).map(({ payload }) => (payload as Sent).text)).toEqual(['hello']);
});

test('after a day it does not go again by itself', async () => {
	await openPage();
	await sendMessage('hall', 'hello');
	await lose();
	for (const entry of kept.values()) entry.attemptedAt -= 25 * 3_600_000;
	expect(texts(await back())).toEqual([]);
});

// The last one: it moves the clock.
test('said in a live room: it goes again from the memory of the page alone, to the same run of the server, for ten minutes', async () => {
	ROOMS.push(CAMPFIRE);
	const say = askingAgain.say;
	const spoken = async (text: string) => { await sendMessage('campfire', text); await settle(); await lose(); };
	await openPage();
	await spoken('pass the salt');
	let line = await back();
	expect([texts(line), kept.size]).toEqual([['pass the salt'], 0]);
	takes(line, sent(line)[0], 'live_1');
	await settle();
	expect(get(unsentMessages)).toEqual([]);

	await spoken('and the bread');
	// Started anew, a server has nothing left of what was said there, so nobody can tell.
	server.run = 'two';
	line = await back();
	await moment();
	expect(texts(line)).toEqual([]);
	expect(rows('campfire').at(-1)).toMatchObject({ text: 'and the bread', ...NOBODY_KNOWS });

	await spoken('and the wine');
	setSystemTime(new Date(Date.now() + 11 * 60_000));
	expect(texts(await back())).toEqual([]);
	expect(kept.size).toBe(0);
	askingAgain.say = say;
	setSystemTime();
});
