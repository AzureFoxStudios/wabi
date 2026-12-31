import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';
import type { Message } from './socket-types';

mock.module('$app/environment', () => ({ browser: false, dev: false, building: false }));

type Asked = { requestId: string; channelId: string; beforeMessageId?: string; afterMessageId?: string; aroundMessageId?: string; limit?: number };
let asked: Asked[] = [];
mock.module('./groupAccess', () => ({ groupMembership: { acceptsContent: () => true } }));
const opens = new Map<string, () => void>();
const realE2ee = await import('./e2ee');
mock.module('./e2ee', () => ({ ...realE2ee, prepareIncomingE2eeMessage: (_room: string, message: Message) => new Promise((done) => opens.set(message.id, () => done({ ...message, text: `opened ${message.id}` }))) }));
mock.module('$lib/wabidb', () => ({ getWabiDB: () => null }));
mock.module('./socketConnection', () => ({ connected: { subscribe: (told: (yes: boolean) => void) => (told(true), () => {}) }, getSocket: () => ({ connected: true, emit: (event: string, request: Asked) => { if (event === 'load-history') asked.push(request); } }) }));

const { deleteMessage, rejectPendingDelete, addOwnRow, channelMessages, _removeOptimisticMessage, _updateOptimisticMessage } = await import('./messageStore');
const pages = await import('./messagePagination');
const { markNotOpened, roomsNotOpened } = await import('./roomsNotOpened');
const { cutWindow, replaceWindow } = await import('./historyWindow');
const { historyRun, inRuns, runsOf } = await import('./historyRuns');
type View = import('./messagePagination').HistoryView;

const ROOM = 'room';
const row = (n: number, more: Partial<Message> = {}) => ({ id: `m${n}`, user: 'a', text: `line ${n}`, timestamp: 1000 + n * 10, type: 'text', ...more }) as unknown as Message;
const run = (from: number, to: number) => Array.from({ length: to - from }, (_, at) => row(from + at));
/** The rows of the view these tests read in. */
let RUN = '';
const ids = (key = RUN) => (get(channelMessages)[key] || []).map((message) => Number(message.id.slice(1)));
const merge = (one: Message[], two: Message[]) => [...new Map([...one, ...two].map((message) => [message.id, message])).values()].sort((a, b) => a.timestamp - b.timestamp);
const answer = (messages: Message[], more: { hasMore?: boolean; hasNewer?: boolean } = {}, request = asked.at(-1)!) => {
	const pending = pages._completeHistoryRequest(request.channelId, request.requestId);
	if (pending) pages._applyHistoryPage(pending, messages, more, merge);
	return Boolean(pending);
};
/** The latest messages of a room just joined. True when the view took them. */
const snapshot = (messages: Message[], hasMore = true, room = ROOM) => {
	const keys = runsOf(room).filter((key) => pages._acceptsSnapshot(key));
	channelMessages.update((all) => ({ ...all, ...Object.fromEntries(keys.map((key) => [key, messages])) }));
	for (const key of keys) pages._snapshotApplied(key, messages, hasMore);
	return keys.includes(RUN);
};
const live = (message: Message) => {
	pages._noteArrival(ROOM, message.id);
	channelMessages.update((all) => inRuns(all, runsOf(ROOM), (rows, key) => (pages._acceptsNewMessage(key) ? [...rows, message] : rows)));
};
let place: string | null = null;
let shown: (string | null)[] = [];
const view = (): View => ({ place: () => place, hold: () => () => {}, stopFollowing: () => {}, show: (id) => { shown.push(id); return id === null || ids().includes(Number(id.slice(1))); } });
let leave = () => {};
const enter = (more: Partial<View> = {}) => { RUN = historyRun(ROOM); leave = pages.registerHistoryView(RUN, { ...view(), ...more }); };

beforeEach(() => {
	leave();
	pages._forgetHistory();
	channelMessages.set({});
	asked = []; place = null; shown = [];
	enter();
});

const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('reading back', () => {
	test('one page at a time, from the oldest row, and only a bounded part is held', () => {
		snapshot(run(950, 1000));
		for (let from = 900; from >= 0; from -= 50) {
			place = `m${from + 60}`;
			pages.loadOlderHistory(RUN);
			pages.loadOlderHistory(RUN);
			expect(asked.at(-1)!.beforeMessageId).toBe(`m${from + 50}`);
			answer(run(from, from + 50), { hasMore: from > 0 });
			expect(ids().length).toBeLessThanOrEqual(300);
		}
		expect(asked.length).toBe(19);
		expect(ids()[0]).toBe(0);
		expect(get(pages.channelHasMoreHistory)[RUN]).toBe(false);
		expect(get(pages.channelHasNewerHistory)[RUN]).toBe(true);
	});

	test('a reader who has not moved keeps the rows they are looking at', () => {
		snapshot(run(950, 1000));
		place = 'm960';
		for (let from = 900; from >= 500; from -= 50) { pages.loadOlderHistory(RUN); answer(run(from, from + 50), { hasMore: true }); }
		expect(ids()).toContain(960);
	});

	test('new messages are counted while the end is not shown, and are all there once it is', () => {
		snapshot(run(400, 450));
		pages.showMessage(RUN, 'm20');
		answer(run(0, 50), { hasMore: false, hasNewer: true });
		live(row(450));
		expect(ids().at(-1)).toBe(49);
		expect(get(pages.channelMissedMessages)[RUN]).toBe(1);
		pages.loadLatestHistory(RUN);
		// It comes after the server read the page and before the page is here.
		live(row(451));
		answer(run(401, 451), { hasMore: true });
		expect(asked.at(-1)!.afterMessageId).toBe('m450');
		live(row(452));
		answer([row(451), row(452)], { hasMore: false });
		expect(ids().slice(-3)).toEqual([450, 451, 452]);
		expect(get(pages.channelMissedMessages)[RUN]).toBeUndefined();
	});

	test('when what came meanwhile cannot be loaded, the room says that it goes on', () => {
		snapshot(run(400, 450));
		pages.showMessage(RUN, 'm20');
		answer(run(0, 50), { hasNewer: true });
		pages.loadLatestHistory(RUN);
		live(row(450));
		answer(run(400, 450), { hasMore: true });
		live(row(451));
		pages._refuseHistoryRequest(ROOM, asked.at(-1)!.requestId, 'failed');
		expect(ids().at(-1)).toBe(449);
		expect(get(pages.channelHasNewerHistory)[RUN]).toBe(true);
		expect(get(pages.channelHistoryFailed)[RUN]).toBe('after');
	});
});

describe('a room whose messages are not known', () => {
	const answered = () => get(pages.channelHasMoreHistory)[RUN] !== undefined;
	test('an empty room is asked again after the connection was gone, somebody may have written there', () => {
		snapshot([], false);
		expect(answered()).toBe(true);
		pages._restartHistoryRequests();
		expect(answered()).toBe(false);
	});
	test('a room with messages keeps what is known of it', () => {
		snapshot(run(0, 3), false);
		pages._restartHistoryRequests();
		expect(answered()).toBe(true);
	});
	test('a new connection starts without the refusals of the one before', () => {
		markNotOpened(ROOM);
		pages._restartHistoryRequests();
		expect(get(roomsNotOpened)).toEqual({});
	});
});

describe('changes while a page is on its way', () => {
	beforeEach(() => { snapshot(run(100, 150)); pages.loadOlderHistory(RUN); });

	test('a message removed meanwhile does not come back', () => {
		pages._noteHistoryChange(ROOM, 'm70', 'gone');
		answer(run(50, 100), { hasMore: true });
		expect(ids()).not.toContain(70);
		expect(ids().length).toBe(99);
	});

	test('a page that is out of date about a message is asked for again', () => {
		pages._noteHistoryChange(ROOM, 'm70', 'changed');
		answer(run(50, 100), { hasMore: true });
		expect(ids()[0]).toBe(100);
		expect(asked.length).toBe(2);
		answer(run(50, 100).map((message) => message.id === 'm70' ? { ...message, text: 'new' } : message), { hasMore: true });
		expect(get(channelMessages)[RUN].find((message) => message.id === 'm70')!.text).toBe('new');
	});

	test('clearing the room leaves the page nothing to add to', () => {
		channelMessages.set({ [ROOM]: [], [RUN]: [] });
		pages._historyCleared(ROOM);
		expect(answer(run(50, 100), { hasMore: true })).toBe(false);
		expect(ids()).toEqual([]);
	});

	test('nor does it arrive after the account or the server changed', () => {
		channelMessages.set({});
		pages._forgetHistory();
		expect(answer(run(50, 100))).toBe(false);
		expect(get(channelMessages)).toEqual({});
	});

	test('it lands in its own room when another one is open by then', () => {
		snapshot(run(0, 3), false, 'other');
		answer(run(50, 100));
		expect(ids('other')).toEqual([0, 1, 2]);
		expect(ids()[0]).toBe(50);
	});

	test('the row to read on from ends with its retention time: the next one takes its place', () => {
		pages._refuseHistoryRequest(ROOM, asked[0].requestId, 'gone');
		expect(asked.at(-1)!.beforeMessageId).toBe('m101');
		expect(ids()[0]).toBe(101);
	});

	test('a refusal is shown, and trying again asks for the same page', () => {
		pages._refuseHistoryRequest(ROOM, asked[0].requestId, 'failed');
		expect(get(pages.channelHistoryFailed)[RUN]).toBe('before');
		pages.retryHistory(RUN);
		expect(get(pages.channelHistoryFailed)[RUN]).toBeUndefined();
		expect(asked.at(-1)!.beforeMessageId).toBe('m100');
	});

	test('the last rows go away while older ones exist: those are loaded', () => {
		answer([], { hasMore: true });
		channelMessages.set({ [ROOM]: [], [RUN]: [] });
		pages._noteHistoryChange(ROOM, 'm149', 'gone');
		expect(asked.length).toBe(2);
	});
});

describe('joining the room again', () => {
	test('somebody reading further back keeps their place, with fresh rows', () => {
		snapshot(run(400, 450));
		place = 'm405';
		expect(snapshot(run(500, 550))).toBe(false);
		expect(asked.at(-1)!.aroundMessageId).toBe('m405');
		live(row(550));
		expect(ids()).not.toContain(550);
		answer(run(355, 455), { hasMore: true, hasNewer: true });
		expect(ids()[0]).toBe(355);
	});

	test('somebody at the end gets the latest, without the rows from before the gap', () => {
		snapshot(run(400, 450));
		expect(snapshot(run(500, 550))).toBe(true);
		pages.loadOlderHistory(RUN);
		expect(asked.at(-1)!.beforeMessageId).toBe('m500');
	});

	test('a latest page that does not meet the rows held does not hide a gap', () => {
		snapshot(run(0, 50));
		pages.loadHistory(RUN, { limit: 50 });
		answer(run(200, 250), { hasMore: true });
		expect(ids()[0]).toBe(200);
	});
});

describe('jumps', () => {
	test('a message that is gone is reported and the rows stay', async () => {
		const missing: string[] = [];
		const stop = pages.onMessageMissing((reason, _room, id) => missing.push(`${reason} ${id}`));
		snapshot(run(400, 450));
		pages.showMessage(RUN, 'm7');
		pages._refuseHistoryRequest(ROOM, asked.at(-1)!.requestId, 'gone');
		await settled();
		stop();
		expect(missing).toEqual(['gone m7']);
		expect(ids()[0]).toBe(400);
	});

	test('a room that is only opening shows the message once it is on screen', async () => {
		leave(); leave = () => {};
		pages.showMessage(ROOM, 'm20');
		enter();
		await settled();
		// The room is joined meanwhile; its latest messages must not push the wanted one away.
		expect(snapshot(run(400, 450))).toBe(false);
		// Nor those the view asks for as it opens.
		pages.loadHistory(RUN, { limit: 50 });
		expect(asked.length).toBe(1);
		answer(run(0, 50), { hasNewer: true });
		await settled();
		expect(shown).toEqual(['m20', 'm20']);
		expect(ids()[0]).toBe(0);
		expect(ids(ROOM)[0]).toBe(400);
	});

	test('a message under notes or settings is shown after those are put away', async () => {
		leave(); let over = true;
		enter({ reveal: () => { const was = over; over = false; return was; } });
		snapshot(run(400, 450));
		pages.showMessage(RUN, 'm420');
		expect(shown).toEqual([]);
		await settled();
		expect([over, shown]).toEqual([false, ['m420']]);
	});
});

describe('one room in two places', () => {
	let beside = '';
	let leaveBeside = () => {};
	let besideShown: (string | null)[] = [];
	const open = (more: Partial<View> = {}) => {
		besideShown = [];
		beside = historyRun(ROOM);
		leaveBeside = pages.registerHistoryView(beside, { ...view(), place: () => null, show: (id) => { besideShown.push(id); return id === null || ids(beside).includes(Number(id.slice(1))); }, ...more });
	};
	beforeEach(() => { leave(); enter({ center: true }); snapshot(run(400, 450)); open(); });
	afterEach(() => leaveBeside());

	test('the second begins with what is known, and a jump in one leaves the other alone', async () => {
		expect(ids(beside)).toEqual(ids());
		pages.showMessage(ROOM, 'm20');
		answer(run(0, 50), { hasNewer: true });
		await settled();
		expect([ids()[0], ids(beside)[0], ids(ROOM)[0]]).toEqual([0, 400, 400]);
		expect([shown.at(-1), besideShown]).toEqual(['m20', []]);
		pages.showMessage(beside, 'm120');
		answer(run(100, 150), { hasMore: true, hasNewer: true });
		await settled();
		expect([ids()[0], ids(beside)[0]]).toEqual([0, 100]);
		pages.loadOlderHistory(beside);
		answer(run(70, 100), { hasMore: true });
		expect([ids()[0], ids(beside)[0], get(pages.channelHasMoreHistory)[beside]]).toEqual([0, 70, true]);
	});

	test('a new message is added where the end is shown and counted where it is not', () => {
		pages.showMessage(RUN, 'm20');
		answer(run(0, 50), { hasNewer: true });
		live(row(450));
		expect([ids().at(-1), ids(beside).at(-1), ids(ROOM).at(-1)]).toEqual([49, 450, 450]);
		expect([get(pages.channelMissedMessages)[RUN], get(pages.channelMissedMessages)[beside]]).toEqual([1, undefined]);
	});

	test('an edit and a delete reach every view that holds the message', () => {
		_updateOptimisticMessage(ROOM, (message) => message.id === 'm410', { text: 'new' });
		_removeOptimisticMessage(ROOM, 'm411');
		for (const key of [ROOM, RUN, beside]) {
			expect(get(channelMessages)[key].find((message) => message.id === 'm410')!.text).toBe('new');
			expect(ids(key)).not.toContain(411);
		}
	});

	test('writing in one view does not take the other from its place', () => {
		leaveBeside(); open({ writing: () => true });
		pages.showMessage(RUN, 'm20');
		answer(run(0, 50), { hasNewer: true });
		const before = asked.length;
		addOwnRow(ROOM, row(1, { id: 'optimistic:1', clientMessageId: 'optimistic:1', deliveryState: 'failed' } as Partial<Message>));
		const last = (key: string) => get(channelMessages)[key].at(-1)!.id;
		expect([last(beside), last(ROOM), last(RUN), asked.length]).toEqual(['optimistic:1', 'optimistic:1', 'm49', before]);
		// At the end of the room it stands there too, once.
		pages.loadLatestHistory(RUN);
		answer(run(400, 450), { hasMore: true });
		expect(get(channelMessages)[RUN].filter((message) => message.id === 'optimistic:1').length).toBe(1);
	});

	test('a view that closes takes its rows and its pages with it, and only its own', () => {
		pages.loadOlderHistory(beside);
		const page = asked.at(-1)!;
		leaveBeside();
		expect(answer(run(370, 400), {}, page)).toBe(false);
		expect([beside in get(channelMessages), ids().length]).toEqual([false, 50]);
	});

	test('when access ends, no view keeps anything', () => {
		pages._forgetHistory(ROOM);
		expect(get(channelMessages)).toEqual({});
		expect(get(pages.channelHasMoreHistory)).toEqual({});
	});
});

describe('the window', () => {
	test('rows of one moment are not parted', () => {
		const rows = [...run(0, 9), row(9, { timestamp: 1000 + 80 }), ...run(10, 20)];
		expect(cutWindow(rows, 'oldest', 9).rows.length).toBe(10);
		expect(cutWindow(rows, 'newest', 11).rows.length).toBe(12);
	});
	test('a message still being sent, or refused, stays', () => {
		const mine = row(99, { id: 'optimistic:1', deliveryState: 'failed' } as Partial<Message>);
		expect(cutWindow([...run(0, 9), mine], 'oldest', 5).rows.at(-1)).toBe(mine);
		expect(replaceWindow([...run(0, 9), mine], run(20, 22)).map((message) => message.id)).toEqual(['m20', 'm21', 'optimistic:1']);
	});
});

const noHole = () => { const now = ids(); expect(now.slice(1).filter((n, at) => n !== now[at] + 1)).toEqual([]); };

describe('what an attack on the first version found', () => {
	const detached = () => { snapshot(run(400, 450)); pages.showMessage(RUN, 'm120'); answer(run(100, 150), { hasMore: true, hasNewer: true }); };

	test('a search cleared while an older page loads leaves no hole', () => {
		snapshot(run(500, 1000));
		pages.loadOlderHistory(RUN);
		pages.keepAround(RUN, null);
		answer(run(400, 500), { hasMore: true });
		noHole();
		pages.loadOlderHistory(RUN);
		expect(asked.at(-1)!.beforeMessageId).toBe('m700');
	});

	test('nor do new messages that cut the window meanwhile', () => {
		snapshot(run(600, 1000));
		pages.loadOlderHistory(RUN);
		live(row(1000)); pages.boundHistory(ROOM);
		answer(run(550, 600), { hasMore: true });
		noHole();
	});

	test('a room that was read far back opens at its latest message the next time', () => {
		detached();
		place = 'm120';
		live(row(450));
		leave(); leave = () => {};
		expect(ids()).toEqual([]);
		enter();
		expect([ids()[0], ids().at(-1)]).toEqual([400, 450]);
		place = null;
		expect(snapshot(run(450, 500))).toBe(true);
	});

	test('a jump whose room was left does not take over a later visit', async () => {
		snapshot(run(400, 450));
		pages.showMessage(RUN, 'm20');
		leave(); leave = () => {};
		shown = [];
		answer(run(0, 50), { hasNewer: true }, asked[0]);
		enter();
		expect(snapshot(run(400, 450))).toBe(true);
		await settled();
		expect(shown).toEqual([]);
	});

	test('an own message that the latest page was read without is asked for', () => {
		detached();
		channelMessages.update((all) => ({ ...all, [RUN]: [...all[RUN], row(450, { id: 'optimistic:1', deliveryState: 'sending' } as Partial<Message>)] }));
		pages.loadLatestHistory(RUN);
		pages._noteArrival(ROOM, 'm450');
		channelMessages.update((all) => ({ ...all, [RUN]: all[RUN].map((message) => message.id === 'optimistic:1' ? row(450) : message) }));
		answer(run(400, 450), { hasMore: true });
		expect(asked.at(-1)!.afterMessageId).toBe('m449');
	});

	test('a room nobody has open goes on taking new messages when a page after them fails', () => {
		leave(); leave = () => {};
		channelMessages.set({ [ROOM]: run(0, 50) });
		pages.loadHistory(ROOM, { limit: 50 });
		live(row(250));
		answer(run(200, 250), { hasMore: true });
		pages._refuseHistoryRequest(ROOM, asked.at(-1)!.requestId, 'failed');
		live(row(251));
		expect(ids(ROOM)).toContain(251);
	});

	test('older messages load after going to the latest failed', () => {
		detached();
		pages.loadLatestHistory(RUN);
		pages._refuseHistoryRequest(ROOM, asked.at(-1)!.requestId, 'failed');
		pages.loadOlderHistory(RUN);
		expect(asked.at(-1)!.beforeMessageId).toBe('m100');
	});

	test('a jump outlives the connection it was asked on', () => {
		snapshot(run(400, 450));
		pages.showMessage(RUN, 'm20');
		const first = asked.at(-1)!;
		pages._restartHistoryRequests();
		expect(asked.at(-1)!.aroundMessageId).toBe('m20');
		expect(asked.at(-1)!.requestId).not.toBe(first.requestId);
		expect(snapshot(run(400, 450))).toBe(false);
	});

	test('the message at the top of the screen was removed while away: the next one marks the place', async () => {
		detached();
		place = 'm120';
		snapshot(run(500, 550));
		place = 'm121';
		pages._refuseHistoryRequest(ROOM, asked.at(-1)!.requestId, 'gone');
		await settled();
		expect(asked.at(-1)!.aroundMessageId).toBe('m121');
	});
});

const holes = (key = RUN) => { const now = ids(key).filter((n) => n < 900000); return now.slice(1).flatMap((n, at) => (n !== now[at] + 1 ? [`${now[at]}->${n}`] : [])); };
const own = (n: number) => row(n, { id: `optimistic:${n}`, clientMessageId: `optimistic:${n}`, deliveryState: 'sending' } as Partial<Message>);
/** The server took a message written here (socketConnectionCore, `message-accepted`). */
const accept = (n: number) => {
	pages._noteArrival(ROOM, `m${n}`);
	pages._dropOwnBelowGap(ROOM, `optimistic:${n}`);
	_updateOptimisticMessage(ROOM, (message) => message.clientMessageId === `optimistic:${n}`, { id: `m${n}`, deliveryState: undefined });
};

describe('what an attack on the views of their own found', () => {
	test('a refused delete does not put the row in the part the reader jumped to', async () => {
		snapshot(run(400, 450));
		await deleteMessage(ROOM, 'm420');
		pages.showMessage(RUN, 'm20');
		answer(run(0, 50), { hasNewer: true });
		rejectPendingDelete('m420', 'no');
		expect(ids().includes(420) ? ids().slice(ids().indexOf(420) - 1, ids().indexOf(420) + 2) : []).toEqual([]);
	});
	test('a refused delete of the last message after an older page came in puts it back at its place', async () => {
		snapshot(run(400, 450));
		pages.loadOlderHistory(RUN);
		await deleteMessage(ROOM, 'm449');
		answer(run(370, 400), { hasMore: true });
		rejectPendingDelete('m449', 'no');
		expect(holes()).toEqual([]);
	});
	test('a message sent just before a jump does not stand below the old ones once it is accepted', () => {
		snapshot(run(400, 450));
		addOwnRow(ROOM, own(450));
		pages.showMessage(RUN, 'm20');
		answer(run(0, 50), { hasNewer: true });
		accept(450);
		expect(holes()).toEqual([]);
	});
	test('nor is it where the next page goes on from', () => {
		snapshot(run(400, 450));
		addOwnRow(ROOM, own(450));
		pages.showMessage(RUN, 'm20');
		answer(run(0, 50), { hasNewer: true });
		accept(450);
		_removeOptimisticMessage(ROOM, 'm49'); pages._noteHistoryChange(ROOM, 'm49', 'gone');
		pages.loadNewerHistory(RUN);
		const cursor = asked.at(-1)!.afterMessageId;
		// What the server answers for that cursor.
		if (cursor === 'm450') answer([], { hasMore: false }); else answer(run(50, 80), { hasMore: true });
		expect([cursor, get(pages.channelHasNewerHistory)[RUN], holes()]).toEqual(['m48', true, ['48->50']]); // 49 is the one that was removed
	});
	test('nor does it stay below a gap when going to the latest fails', () => {
		snapshot(run(400, 450));
		pages.showMessage(RUN, 'm20');
		answer(run(0, 50), { hasNewer: true });
		addOwnRow(ROOM, own(450)); // asks for the latest
		accept(450);
		pages._refuseHistoryRequest(ROOM, asked.at(-1)!.requestId, 'failed');
		expect(holes()).toEqual([]);
	});
	test('a view that searches keeps what it gathered when the room is joined again', () => {
		let searching = false;
		leave(); enter({ gathers: () => searching, place: () => null });
		snapshot(run(600, 1000));
		searching = true;
		for (let f = 500; f >= 0; f -= 100) { pages.loadOlderHistory(RUN); answer(run(f, f + 100), { hasMore: f > 0 }); }
		expect(ids().length).toBe(1000);
		snapshot(run(950, 1000)); // the same room opened beside it: join-channel -> channel-messages
		expect(ids().length).toBe(1000);
	});
	test('a reaction or a pin that comes while an envelope opens late is kept', async () => {
		snapshot([...run(0, 3), row(3, { text: 'wabi-e2ee-v1:x' })]);
		channelMessages.update((all) => inRuns(all, runsOf(ROOM), (rows) => rows.map((m) => m.id === 'm3' ? { ...m, reactions: { a: ['user-1'] }, isPinned: true } as any : m)));
		opens.get('m3')!(); await settled();
		const last = get(channelMessages)[RUN].at(-1) as any;
		expect([last.text, last.reactions, last.isPinned]).toEqual(['opened m3', { a: ['user-1'] }, true]);
	});
	test('written from a dialog, with two views far back: only the center goes to the latest', async () => {
		leave(); enter({ center: true, writing: () => false });
		const beside = historyRun(ROOM);
		const stop = pages.registerHistoryView(beside, { ...view(), show: () => false, writing: () => false });
		snapshot(run(400, 450));
		for (const key of [RUN, beside]) { pages.showMessage(key, 'm20'); answer(run(0, 50), { hasNewer: true }); }
		const before = asked.length;
		addOwnRow(ROOM, own(450));
		stop();
		expect(asked.length - before).toBe(1);
	});
	test('a directions card from elsewhere stands at the end here too', () => {
		snapshot(run(400, 450));
		pages.showMessage(RUN, 'm20');
		answer(run(0, 50), { hasNewer: true });
		channelMessages.update((all) => inRuns(all, [ROOM], (rows) => [...rows, row(900001, { localCard: {} } as any)]));
		pages.loadLatestHistory(RUN);
		answer(run(400, 450), { hasMore: true });
		expect(ids().at(-1)).toBe(900001);
	});
	test('rows under a closed view do not outlive access', async () => {
		channelMessages.set({}); snapshot(run(0, 50)); place = 'm5'; snapshot(run(500, 550));
		pages._refuseHistoryRequest(ROOM, asked.at(-1)!.requestId, 'gone');
		const old = RUN; leave(); leave = () => {}; // closed in the same task
		await settled();
		const late = asked.at(-1)!; if (!late.aroundMessageId) answer(run(500, 550), {}, late);
		pages._forgetHistory(ROOM);
		expect(Object.keys(get(channelMessages)).map((k) => k === old ? 'closed view' : k)).toEqual([]);
	});
	test('850 new messages while somebody reads near the oldest row: the place is kept', () => {
		snapshot(run(0, 50)); place = 'm10';
		for (let n = 50; n < 900; n++) { live(row(n)); pages.boundHistory(ROOM); }
		expect(ids()).toContain(10); expect(holes()).toEqual([]); expect(ids().length).toBeLessThanOrEqual(400); expect(ids(ROOM).length).toBeLessThanOrEqual(401);
	});
	test('own messages alone stay bounded too', () => {
		snapshot(run(0, 50));
		for (let n = 50; n < 1200; n++) { addOwnRow(ROOM, own(n)); accept(n); pages.boundHistory(ROOM); }
		expect(ids().length).toBeLessThanOrEqual(400);
	});
	test('messages that come while a gap is being filled are all there', () => {
		snapshot(run(400, 450)); pages.showMessage(RUN, 'm20'); answer(run(0, 50), { hasNewer: true });
		pages.loadLatestHistory(RUN); for (let n = 450; n < 700; n++) live(row(n));
		answer(run(400, 450), { hasMore: true });
		while (asked.at(-1)!.afterMessageId) { const from = Number(asked.at(-1)!.afterMessageId!.slice(1)) + 1;  if (!answer(run(from, Math.min(707, from + 100)), { hasMore: from + 100 < 707 })) break; }
		expect(holes()).toEqual([]);
	});
});
