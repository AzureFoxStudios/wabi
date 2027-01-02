import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';
import type { Message } from './socket-types';
import type { Finding } from './messagePagination';

mock.module('$app/environment', () => ({ browser: false, dev: false, building: false }));
mock.module('$lib/wabidb', () => ({ getWabiDB: () => null }));
type Asked = { requestId: string; channelId: string; beforeMessageId?: string; limit?: number; find?: Finding };
let asked: Asked[] = [];
mock.module('./socketConnection', () => ({ connected: { subscribe: (told: (yes: boolean) => void) => (told(true), () => {}) }, getSocket: () => ({ connected: true, emit: (event: string, request: Asked) => { if (event === 'load-history') asked.push(request); } }) }));

const { channelMessages, _removeOptimisticMessage } = await import('./messageStore');
const pages = await import('./messagePagination');
const { createRoomSearch } = await import('./roomSearch');
const { historyRun, inRuns, runsOf } = await import('./historyRuns');
const { filterMessages } = await import('./components/chat/searchFilter');

const ROOM = 'room';
const row = (n: number, text = `line ${n}`) => ({ id: `m${n}`, user: 'ann', text, timestamp: 1000 + n * 10, type: 'text' }) as unknown as Message;
const run = (from: number, to: number, text?: string) => Array.from({ length: to - from }, (_, at) => row(from + at, text));
const merge = (one: Message[], two: Message[]) => [...new Map([...one, ...two].map((message) => [message.id, message])).values()].sort((a, b) => a.timestamp - b.timestamp);
const soon = () => new Promise((resolve) => setTimeout(resolve, 5));
const answer = (messages: Message[], more: { hasMore?: boolean; found?: { below: number | null } } = {}, request = asked.at(-1)!) => {
	const pending = pages._completeHistoryRequest(request.channelId, request.requestId);
	if (pending) pages._applyHistoryPage(pending, messages, more, merge);
	return Boolean(pending);
};
const live = (message: Message) => {
	pages._noteArrival(ROOM, message.id);
	channelMessages.update((all) => inRuns(all, runsOf(ROOM), (rows, key) => (pages._acceptsNewMessage(key) ? [...rows, message] : rows)));
};

let RUN = '', words = '', leave = () => {};
let shown: (string | null)[] = [];
let search: ReturnType<typeof createRoomSearch>;
/** What the chat draws (Chat.svelte). */
const results = () => filterMessages(get(channelMessages)[get(search).key || RUN] ?? [], words, Infinity).map((message) => Number(message.id.slice(1)));
const look = async (next: string, here = false) => { words = next; search.look(next ? ROOM : '', next, here); await soon(); };

beforeEach(() => {
	pages._forgetHistory();
	pages.serverSearches.set(true);
	asked = []; shown = []; words = '';
	channelMessages.set({ [ROOM]: run(400, 450) });
	RUN = historyRun(ROOM);
	leave = pages.registerHistoryView(RUN, { center: true, place: () => null, hold: () => () => {}, stopFollowing: () => {}, show: (id) => { shown.push(id); return true; }, gathers: () => Boolean(words), endSearch: () => { words = ''; search.look('', '', false); } });
	pages._snapshotApplied(RUN, run(400, 450), true);
	search = createRoomSearch(() => RUN, () => results().length, 0);
});
afterEach(() => { search.stop(); leave(); });

describe('the server looks through the whole room', () => {
	test('one question, and the rows on screen until the answer is there', async () => {
		await look('line 44');
		expect(asked.map(({ find, limit }) => ({ find, limit }))).toEqual([{ find: { text: 'line 44' }, limit: 30 }]);
		expect([get(search).key, get(search).looking, results().length]).toEqual(['', true, 10]);
		answer([row(44, 'line 44'), ...run(440, 450)], { found: { below: null } });
		expect([results()[0], results().length, get(search).looking, get(search).more]).toEqual([44, 11, false, false]);
		// The room itself was not read back for it.
		expect(get(channelMessages)[RUN].length).toBe(50);
	});

	test('it asks on by itself until there is a page of results, and then when somebody wants older ones', async () => {
		await look('tea');
		answer(run(300, 310, 'tea'), { found: { below: 7000 } });
		expect([asked.length, asked[1].find, asked[1].limit, get(search).looking]).toEqual([2, { text: 'tea', below: 7000 }, 20, true]);
		answer(run(100, 120, 'tea'), { found: { below: 40 } });
		expect([results().length, results()[0], asked.length, get(search).looking, get(search).more]).toEqual([30, 100, 2, false, true]);
		pages.loadOlderHistory(get(search).key);
		pages.loadOlderHistory(get(search).key);
		expect([asked.length, asked[2].find, asked[2].limit]).toEqual([3, { text: 'tea', below: 40 }, 30]);
		answer([row(3, 'tea')], { found: { below: null } });
		expect([results()[0], results().length, get(search).more]).toEqual([3, 31, false]);
	});

	test('who wrote it and what it has are asked for too', async () => {
		await look('by:"Ann B" has:image has:link cake');
		expect(asked[0].find).toEqual({ text: 'cake', by: 'Ann B', has: ['image', 'link'] });
	});

	test('more letters narrow what was found, other words begin anew', async () => {
		await look('te');
		answer([row(10, 'ten'), row(20, 'tea')], { found: { below: null } });
		await look('tea');
		expect([results(), get(search).looking, asked.at(-1)!.find]).toEqual([[20], true, { text: 'tea' }]);
		const first = asked.at(-1)!;
		await look('line 40');
		expect([results()[0], results().length]).toEqual([400, 10]);
		expect(answer([row(20, 'tea')], { found: { below: null } }, first)).toBe(false);
		answer([row(40), ...run(400, 410)], { found: { below: null } });
		expect(results()[0]).toBe(40);
	});

	test('a message that comes, goes or changes meanwhile', async () => {
		await look('tea');
		live(row(450, 'tea too'));
		live(row(451, 'coffee'));
		pages._noteHistoryChange(ROOM, 'm20', 'gone');
		answer([row(10, 'tea'), row(20, 'tea')], { found: { below: null } });
		expect(results()).toEqual([10, 450]);
		live(row(452, 'more tea'));
		_removeOptimisticMessage(ROOM, 'm10');
		expect(results()).toEqual([450, 452]);
		await look('tea t');
		pages._noteHistoryChange(ROOM, 'm450', 'changed');
		answer([row(450, 'tea too')], { found: { below: null } });
		expect([asked.at(-1)!.find, asked.length]).toEqual([{ text: 'tea t' }, 3]);
	});

	test('after a new connection it looks again, so that nothing deleted meanwhile stays', async () => {
		await look('tea');
		answer(run(300, 330, 'tea'), { found: { below: 90 } });
		pages.loadOlderHistory(get(search).key);
		answer(run(200, 230, 'tea'), { found: { below: 50 } });
		pages._restartHistoryRequests();
		// As many as there were, so that nobody loses the old result they read.
		expect([asked.at(-1)!.find, asked.at(-1)!.limit]).toEqual([{ text: 'tea' }, 60]);
		expect(pages._acceptsSnapshot(get(search).key)).toBe(false);
		answer([...run(205, 230, 'tea'), ...run(300, 330, 'tea')], { found: { below: null } });
		expect([results()[0], results().length]).toEqual([205, 55]);
	});

	test('the rows found are not cut with those of the room', async () => {
		await look('tea');
		answer(run(0, 30, 'tea'), { found: { below: 90 } });
		const key = get(search).key;
		channelMessages.update((all) => ({ ...all, [key]: run(0, 900, 'tea') }));
		pages.boundHistory(ROOM);
		expect(results().length).toBe(900);
	});

	test('a question without an answer says so and can be asked again', async () => {
		await look('tea');
		pages._refuseHistoryRequest(ROOM, asked[0].requestId, 'failed');
		expect([get(search).failed, get(search).looking]).toEqual([true, false]);
		search.again();
		expect([asked.length, asked[1].find, get(search).failed, get(search).looking]).toEqual([2, { text: 'tea' }, false, true]);
	});

	test('the end of a search takes its rows with it', async () => {
		await look('tea');
		answer([row(10, 'tea')], { found: { below: 5 } });
		const key = get(search).key;
		pages.loadOlderHistory(key);
		await look('');
		expect([runsOf(ROOM), key in get(channelMessages), get(search)]).toEqual([[ROOM, RUN], false, { key: '', looking: false, failed: false, more: false }]);
		expect(answer([row(5, 'tea')], { found: { below: null } })).toBe(false);
	});

	test('a room that is closed to somebody, or another account, ends it for good', async () => {
		await look('tea');
		answer(run(300, 330, 'tea'), { found: { below: 90 } });
		const key = get(search).key;
		pages._forgetHistory(ROOM);
		pages._restartHistoryRequests();
		pages.loadOlderHistory(key);
		expect([asked.length, get(search).key, key in get(channelMessages)]).toEqual([1, '', false]);
		await look('tea t');
		expect(asked.length).toBe(2);
		pages._forgetHistory();
		pages._restartHistoryRequests();
		expect(asked.length).toBe(2);
	});

	test('a message that a result answers is shown in the room', async () => {
		await look('tea');
		answer([row(10, 'tea')], { found: { below: null } });
		pages.showMessage(get(search).key, 'm420');
		await soon(); await soon();
		expect([words, shown]).toEqual(['', ['m420']]);
	});
});

describe('this device looks itself', () => {
	test('in a private chat the words go nowhere', async () => {
		await look('tea', true);
		expect(asked.map(({ find, beforeMessageId, limit }) => ({ find, beforeMessageId, limit }))).toEqual([{ find: undefined, beforeMessageId: 'm400', limit: 100 }]);
		answer(run(300, 400, 'tea'), { hasMore: true });
		await soon();
		expect([asked.length, results().length, get(search)]).toEqual([1, 100, { key: '', looking: false, failed: false, more: false }]);
	});

	test('with a server from before, page by page to the beginning of the room', async () => {
		await look('tea');
		// It knows nothing of a search and sends the latest messages.
		answer(run(420, 450), { hasMore: true });
		await soon();
		expect([get(pages.serverSearches), asked.length, asked[1].find, asked[1].beforeMessageId, get(search).looking]).toEqual([false, 2, undefined, 'm400', true]);
		answer([row(300, 'tea'), ...run(301, 400)], { hasMore: true });
		await soon();
		expect(asked[2].beforeMessageId).toBe('m300');
		answer([row(0, 'tea')], { hasMore: false });
		await soon();
		expect([results(), asked.length, get(search).looking]).toEqual([[0, 300], 3, false]);
		// It is not asked again before the next connection: it may be a newer one by then.
		await look('coffee');
		expect(asked.at(-1)!.find).toBeUndefined();
		pages._restartHistoryRequests();
		await look('line 2');
		expect(asked.at(-1)!.find).toEqual({ text: 'line 2' });
	});

	test('reading back ends with the search', async () => {
		await look('tea', true);
		await look('');
		answer(run(300, 400), { hasMore: true });
		await soon();
		expect([asked.length, get(search).looking]).toEqual([1, false]);
	});
});
