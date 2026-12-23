import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';
import type { Message } from './socket-types';

mock.module('$app/environment', () => ({ browser: false, dev: false, building: false }));

type Asked = { requestId: string; channelId: string; beforeMessageId?: string; afterMessageId?: string; aroundMessageId?: string; limit?: number };
let asked: Asked[] = [];
mock.module('./groupAccess', () => ({ groupMembership: { acceptsContent: () => true } }));
mock.module('$lib/wabidb', () => ({ getWabiDB: () => null }));
mock.module('./socketConnection', () => ({ connected: { subscribe: (told: (yes: boolean) => void) => (told(true), () => {}) }, getSocket: () => ({ connected: true, emit: (event: string, request: Asked) => { if (event === 'load-history') asked.push(request); } }) }));

const { channelMessages } = await import('./messageStore');
const pages = await import('./messagePagination');
const { cutWindow, replaceWindow } = await import('./historyWindow');
type View = import('./messagePagination').HistoryView;

const ROOM = 'room';
const row = (n: number, more: Partial<Message> = {}) => ({ id: `m${n}`, user: 'a', text: `line ${n}`, timestamp: 1000 + n * 10, type: 'text', ...more }) as unknown as Message;
const run = (from: number, to: number) => Array.from({ length: to - from }, (_, at) => row(from + at));
const ids = (room = ROOM) => (get(channelMessages)[room] || []).map((message) => Number(message.id.slice(1)));
const merge = (one: Message[], two: Message[]) => [...new Map([...one, ...two].map((message) => [message.id, message])).values()].sort((a, b) => a.timestamp - b.timestamp);
const answer = (messages: Message[], more: { hasMore?: boolean; hasNewer?: boolean } = {}, request = asked.at(-1)!) => {
	const pending = pages._completeHistoryRequest(request.channelId, request.requestId);
	if (pending) pages._applyHistoryPage(pending, messages, more, merge);
	return Boolean(pending);
};
const snapshot = (messages: Message[], hasMore = true, room = ROOM) => {
	if (!pages._acceptsSnapshot(room)) return false;
	channelMessages.update((all) => ({ ...all, [room]: messages }));
	pages._snapshotApplied(room, messages, hasMore);
	return true;
};
const live = (message: Message) => {
	if (pages._acceptsNewMessage(ROOM, message.id)) channelMessages.update((all) => ({ ...all, [ROOM]: [...(all[ROOM] || []), message] }));
};
let place: string | null = null;
let shown: (string | null)[] = [];
const view = (): View => ({ place: () => place, hold: () => () => {}, stopFollowing: () => {}, show: (id) => { shown.push(id); return id === null || ids().includes(Number(id.slice(1))); } });
let leave = () => {};

beforeEach(() => {
	leave();
	pages._forgetHistory();
	channelMessages.set({});
	asked = []; place = null; shown = [];
	leave = pages.registerHistoryView(ROOM, view());
});

const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('reading back', () => {
	test('one page at a time, from the oldest row, and only a bounded part is held', () => {
		snapshot(run(950, 1000));
		for (let from = 900; from >= 0; from -= 50) {
			place = `m${from + 60}`;
			pages.loadOlderHistory(ROOM);
			pages.loadOlderHistory(ROOM);
			expect(asked.at(-1)!.beforeMessageId).toBe(`m${from + 50}`);
			answer(run(from, from + 50), { hasMore: from > 0 });
			expect(ids().length).toBeLessThanOrEqual(300);
		}
		expect(asked.length).toBe(19);
		expect(ids()[0]).toBe(0);
		expect(get(pages.channelHasMoreHistory)[ROOM]).toBe(false);
		expect(get(pages.channelHasNewerHistory)[ROOM]).toBe(true);
	});

	test('a reader who has not moved keeps the rows they are looking at', () => {
		snapshot(run(950, 1000));
		place = 'm960';
		for (let from = 900; from >= 500; from -= 50) { pages.loadOlderHistory(ROOM); answer(run(from, from + 50), { hasMore: true }); }
		expect(ids()).toContain(960);
	});

	test('new messages are counted while the end is not shown, and are all there once it is', () => {
		snapshot(run(400, 450));
		pages.showMessage(ROOM, 'm20');
		answer(run(0, 50), { hasMore: false, hasNewer: true });
		live(row(450));
		expect(ids().at(-1)).toBe(49);
		expect(get(pages.channelMissedMessages)[ROOM]).toBe(1);
		pages.loadLatestHistory(ROOM);
		// It comes after the server read the page and before the page is here.
		live(row(451));
		answer(run(401, 451), { hasMore: true });
		expect(asked.at(-1)!.afterMessageId).toBe('m450');
		live(row(452));
		answer([row(451), row(452)], { hasMore: false });
		expect(ids().slice(-3)).toEqual([450, 451, 452]);
		expect(get(pages.channelMissedMessages)[ROOM]).toBeUndefined();
	});

	test('when what came meanwhile cannot be loaded, the room says that it goes on', () => {
		snapshot(run(400, 450));
		pages.showMessage(ROOM, 'm20');
		answer(run(0, 50), { hasNewer: true });
		pages.loadLatestHistory(ROOM);
		live(row(450));
		answer(run(400, 450), { hasMore: true });
		live(row(451));
		pages._refuseHistoryRequest(ROOM, asked.at(-1)!.requestId, 'failed');
		expect(ids().at(-1)).toBe(449);
		expect(get(pages.channelHasNewerHistory)[ROOM]).toBe(true);
		expect(get(pages.channelHistoryFailed)[ROOM]).toBe('after');
	});
});

describe('changes while a page is on its way', () => {
	beforeEach(() => { snapshot(run(100, 150)); pages.loadOlderHistory(ROOM); });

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
		expect(get(channelMessages)[ROOM].find((message) => message.id === 'm70')!.text).toBe('new');
	});

	test('clearing the room leaves the page nothing to add to', () => {
		channelMessages.set({ [ROOM]: [] });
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
		expect(get(pages.channelHistoryFailed)[ROOM]).toBe('before');
		pages.retryHistory(ROOM);
		expect(get(pages.channelHistoryFailed)[ROOM]).toBeUndefined();
		expect(asked.at(-1)!.beforeMessageId).toBe('m100');
	});

	test('the last rows go away while older ones exist: those are loaded', () => {
		answer([], { hasMore: true });
		channelMessages.set({ [ROOM]: [] });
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
		pages.loadOlderHistory(ROOM);
		expect(asked.at(-1)!.beforeMessageId).toBe('m500');
	});

	test('a latest page that does not meet the rows held does not hide a gap', () => {
		snapshot(run(0, 50));
		pages.loadHistory(ROOM, { limit: 50 });
		answer(run(200, 250), { hasMore: true });
		expect(ids()[0]).toBe(200);
	});
});

describe('jumps', () => {
	test('a message that is gone is reported and the rows stay', async () => {
		const missing: string[] = [];
		const stop = pages.onMessageMissing((reason, _room, id) => missing.push(`${reason} ${id}`));
		snapshot(run(400, 450));
		pages.showMessage(ROOM, 'm7');
		pages._refuseHistoryRequest(ROOM, asked.at(-1)!.requestId, 'gone');
		await settled();
		stop();
		expect(missing).toEqual(['gone m7']);
		expect(ids()[0]).toBe(400);
	});

	test('a room that is only opening shows the message once it is on screen', async () => {
		leave(); leave = () => {};
		pages.showMessage(ROOM, 'm20');
		answer(run(0, 50), { hasNewer: true });
		// The room is joined meanwhile; its latest messages must not push the wanted one away.
		expect(snapshot(run(400, 450))).toBe(false);
		leave = pages.registerHistoryView(ROOM, view());
		await settled();
		expect(shown).toEqual(['m20']);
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
	const detached = () => { snapshot(run(400, 450)); pages.showMessage(ROOM, 'm120'); answer(run(100, 150), { hasMore: true, hasNewer: true }); };

	test('a search cleared while an older page loads leaves no hole', () => {
		snapshot(run(500, 1000));
		pages.loadOlderHistory(ROOM);
		pages.keepAround(ROOM, null);
		answer(run(400, 500), { hasMore: true });
		noHole();
		pages.loadOlderHistory(ROOM);
		expect(asked.at(-1)!.beforeMessageId).toBe('m700');
	});

	test('nor do new messages that cut the window meanwhile', () => {
		snapshot(run(600, 1000));
		pages.loadOlderHistory(ROOM);
		live(row(1000)); pages.boundHistory(ROOM);
		answer(run(550, 600), { hasMore: true });
		noHole();
	});

	test('a room that was read far back opens at its latest message the next time', () => {
		detached();
		place = 'm120';
		leave(); leave = () => {};
		expect(ids()).toEqual([]);
		leave = pages.registerHistoryView(ROOM, view());
		expect(get(pages.channelHistoryLoading)[ROOM]).toBe(true);
		expect(snapshot(run(450, 500))).toBe(true);
	});

	test('a jump whose room was left does not take over a later visit', async () => {
		snapshot(run(400, 450));
		pages.showMessage(ROOM, 'm20');
		leave(); leave = () => {};
		shown = [];
		answer(run(0, 50), { hasNewer: true }, asked[0]);
		leave = pages.registerHistoryView(ROOM, view());
		expect(snapshot(run(400, 450))).toBe(true);
		await settled();
		expect(shown).toEqual([]);
	});

	test('an own message that the latest page was read without is asked for', () => {
		detached();
		channelMessages.update((all) => ({ ...all, [ROOM]: [...all[ROOM], row(450, { id: 'optimistic:1', deliveryState: 'sending' } as Partial<Message>)] }));
		pages.loadLatestHistory(ROOM);
		pages._noteArrival(ROOM, 'm450');
		channelMessages.update((all) => ({ ...all, [ROOM]: all[ROOM].map((message) => message.id === 'optimistic:1' ? row(450) : message) }));
		answer(run(400, 450), { hasMore: true });
		expect(asked.at(-1)!.afterMessageId).toBe('m449');
	});

	test('a private chat goes on taking new messages when a page after them fails', () => {
		leave(); leave = () => {};
		channelMessages.set({ [ROOM]: run(0, 50) });
		pages.loadHistory(ROOM, { limit: 50 });
		live(row(250));
		answer(run(200, 250), { hasMore: true });
		pages._refuseHistoryRequest(ROOM, asked.at(-1)!.requestId, 'failed');
		live(row(251));
		expect(ids()).toContain(251);
	});

	test('older messages load after going to the latest failed', () => {
		detached();
		pages.loadLatestHistory(ROOM);
		pages._refuseHistoryRequest(ROOM, asked.at(-1)!.requestId, 'failed');
		pages.loadOlderHistory(ROOM);
		expect(asked.at(-1)!.beforeMessageId).toBe('m100');
	});

	test('a jump outlives the connection it was asked on', () => {
		snapshot(run(400, 450));
		pages.showMessage(ROOM, 'm20');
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

	test('a second view of the room does not take the first one from its place', () => {
		detached();
		place = 'm120';
		const second = pages.registerHistoryView(ROOM, { ...view(), place: () => null });
		pages.loadHistory(ROOM, { limit: 50 });
		second();
		expect(asked.at(-1)!.aroundMessageId).toBe('m120');
	});
});
