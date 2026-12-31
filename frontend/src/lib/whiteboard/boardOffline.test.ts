import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test';

// What is drawn while the connection is away must survive its return, next to what others drew
// meanwhile and without what they erased. A board counts as saved when the server says so.

type Any = any;
const store = (value: Any) => {
	const listeners = new Set<(value: Any) => void>();
	return { set(next: Any) { value = next; for (const run of listeners) run(next); }, subscribe(run: (value: Any) => void) { listeners.add(run); run(value); return () => listeners.delete(run); } };
};
/** One server with its boards: it takes a save only with the version it last gave. While it is slow, what comes in waits in `later`. */
const server = { boards: new Map<string, Any>(), answers: true, refuses: '', slow: false, later: [] as Array<[string, () => void]> };
let socket: Any = null;
const socketStore = store(null), connected = store(false), currentUser = store({ id: 's1', dbUserId: 1 });
mock.module('$lib/socket-manager', () => ({ getSocket: () => socket, socket: socketStore, connected, currentUser }));
mock.module('$lib/tauri-platform', () => ({ isTauriRuntime: () => false }));
mock.module('$lib/api/channelAccess', () => ({ channelJoinSettled: async () => {} }));
const windowEvents = new Map<string, (event: Any) => void>();
Object.assign(globalThis, {
	document: { hidden: false, addEventListener() {}, removeEventListener() {} },
	window: { addEventListener: (event: string, run: (event: Any) => void) => windowEvents.set(event, run), removeEventListener: (event: string) => windowEvents.delete(event) }
});

function connect() {
	const heard = new Map<string, Set<(payload: Any) => void>>();
	const mine = {
		sent: [] as Array<[string, Any]>,
		on(event: string, run: (payload: Any) => void) { heard.set(event, (heard.get(event) ?? new Set()).add(run)); },
		off(event: string, run: (payload: Any) => void) { heard.get(event)?.delete(run); },
		say(event: string, payload: Any) { for (const run of [...(heard.get(event) ?? [])]) run(structuredClone(payload)); },
		emit(event: string, payload: Any) {
			mine.sent.push([event, structuredClone(payload)]);
			const { boardId } = payload, board = server.boards.get(boardId);
			const answer = (board = server.boards.get(boardId)) => {
				if (socket !== mine) return;
				if (event === 'whiteboard:join') mine.say('whiteboard:joined', { boardId, document: board, capability: { read: true, write: true } });
				if (event === 'whiteboard:patch') mine.say('whiteboard:ack', { boardId, patchId: '', version: board.version });
				if (event !== 'whiteboard:snapshot') return;
				if (server.refuses) return mine.say('whiteboard:error', { boardId, code: server.refuses, message: 'refused' });
				if (payload.document.version !== board.version) return mine.say('whiteboard:error', { boardId, code: 'VERSION_CONFLICT', message: '' });
				// The store keeps JSON: the order of the fields is not kept.
				server.boards.set(boardId, sorted({ ...structuredClone(payload.document), version: board.version + 1 }));
				mine.say('whiteboard:ack', { boardId, patchId: null, version: board.version + 1 });
			};
			if (server.slow) server.later.push([event, answer]);
			else if (server.answers) queueMicrotask(() => answer(board));
		}
	};
	socket = mine;
	socketStore.set(mine);
	connected.set(true);
	return mine;
}
function disconnect() { socket = null; socketStore.set(null); connected.set(false); }
const sorted = (value: Any): Any => Array.isArray(value) ? value.map(sorted)
	: value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])])) : value;

const { createSyncSession } = await import('./boardSync');
const { boardStore } = await import('./boardStore');
/** Time passes on the test's own clock, and what became due finishes in between. */
const wait = async (ms = 5) => {
	for (let left = ms; left > 0; left -= 50) {
		jest.advanceTimersByTime(Math.min(left, 50));
		for (let turn = 0; turn < 20; turn++) await Promise.resolve();
	}
};
const rect = (id: string, more = {}) => ({ id, type: 'rect', x: 0, y: 0, width: 1, height: 1, zIndex: 0, layerId: 'layer-default', ...more }) as Any;
const shown = () => boardStore.getSnapshotDocument().elements as Any[];
const ids = (elements: Any[] = shown()) => elements.map((one) => one.id).sort();
const kept = (channel: string) => server.boards.get(`channel:${channel}`);
const dirty = () => { let value = false; boardStore.subscribe((state) => { value = state.isDirty; })(); return value; };
const saves = () => (socket?.sent ?? []).filter(([event]: [string]) => event === 'whiteboard:snapshot').length;
/** The slow server gets to what came in, in turn. */
const catchUp = () => { for (const [, answer] of server.later) answer(); Object.assign(server, { slow: false, later: [] }); };
/** Somebody else's saved change, made while this person is away. */
const others = (channel: string, change: (board: Any) => void) => { const board = structuredClone(kept(channel)); change(board); board.version += 1; server.boards.set(board.boardId, board); };

let sessions: Array<{ destroy(): void }> = [];
async function open(channel: string, elements: Any[] = []) {
	const boardId = `channel:${channel}`;
	if (!server.boards.has(boardId)) server.boards.set(boardId, { boardId, version: 3, layers: [], elements });
	const seen: Any[] = [];
	const session = createSyncSession(channel, { onError: (payload) => seen.push(payload.code), onKeptBoth: (count) => seen.push(count) } as Any);
	sessions.push(session);
	await wait();
	return { ...session, seen };
}

describe('a whiteboard whose connection goes away and comes back', () => {
	beforeEach(() => { jest.useFakeTimers(); });
	afterEach(async () => {
		Object.assign(server, { answers: true, refuses: '', slow: false, later: [] });
		connect(); await wait();
		for (const session of sessions) session.destroy();
		sessions = [];
		await wait(); disconnect();
		jest.useRealTimers();
	});

	test('what was drawn meanwhile is saved, next to what others drew and without what they erased', async () => {
		connect();
		await open('restart', [rect('old'), rect('erased by them'), rect('erased by me'), rect('moved by them')]);
		disconnect();
		boardStore.addElement(rect('drawn while away 1'));
		await wait(2100); // the time after which a change is saved
		expect(dirty()).toBe(true);
		boardStore.addElement(rect('drawn while away 2'));
		boardStore.updateElement('old', { fillColor: '#123456' } as Any);
		boardStore.updateElement('erased by them', { x: 9 } as Any);
		boardStore.deleteElements(['erased by me']);
		boardStore.setCanvasBgColor('#fff8e7');
		others('restart', (board) => {
			board.elements = board.elements.filter((one: Any) => one.id !== 'erased by them');
			board.elements.push(rect('drawn by them'));
			board.elements.find((one: Any) => one.id === 'moved by them').x = 50;
			board.elements.find((one: Any) => one.id === 'old').y = 7;
		});
		connect();
		await wait(20);
		const everything = ['drawn by them', 'drawn while away 1', 'drawn while away 2', 'moved by them', 'old'];
		for (const board of [shown(), kept('restart').elements]) {
			expect(ids(board)).toEqual(everything);
			expect(board.find((one: Any) => one.id === 'moved by them').x).toBe(50);
			expect(board.find((one: Any) => one.id === 'old')).toMatchObject({ fillColor: '#123456', y: 7 });
		}
		expect(kept('restart').canvasBgColor).toBe('#fff8e7');
		expect([dirty(), saves()]).toEqual([false, 1]);
	});

	test('a save the server never answered is not taken for done', async () => {
		connect();
		await open('silent', [rect('old')]);
		server.answers = false;
		boardStore.addElement(rect('mine'));
		await wait(2100);
		expect([saves(), dirty()]).toEqual([1, true]);
		disconnect();
		server.answers = true;
		connect();
		await wait(20);
		expect(ids(kept('silent').elements)).toEqual(['mine', 'old']);
		expect(dirty()).toBe(false);
	});

	test('a save that takes longer than ten seconds: what is drawn meanwhile is not lost', async () => {
		connect();
		await open('slow', [rect('old')]);
		server.slow = true;
		boardStore.addElement(rect('one'));
		await wait(2100);
		boardStore.addElement(rect('two'));
		await wait(11_000);
		expect(saves()).toBe(1);
		let asked = 0;
		windowEvents.get('beforeunload')?.({ preventDefault: () => { asked += 1; } });
		expect(asked).toBe(1);
		// The app has asked for the board. Here it comes before the save is done, so the save is made a
		// second time, and the confirmation of the first must not count for the second.
		server.later.find(([event]) => event === 'whiteboard:join')![1]();
		boardStore.addElement(rect('three'));
		server.later = server.later.filter(([event]) => event === 'whiteboard:snapshot');
		expect(server.later).toHaveLength(2);
		catchUp();
		await wait(4400);
		expect(ids()).toEqual(['old', 'one', 'three', 'two']);
		expect(ids(kept('slow').elements)).toEqual(['old', 'one', 'three', 'two']);
		expect(dirty()).toBe(false);
	});

	test('the board as it was before a save is not the answer to it, when it was asked for earlier', async () => {
		connect();
		await open('late', [rect('old')]);
		server.slow = true;
		boardStore.addElement(rect('one'));
		await wait(12_200);
		// The app has asked for the board. The save is done, and the board is still on its way.
		server.later.find(([event]) => event === 'whiteboard:snapshot')![1]();
		server.later = server.later.filter(([event]) => event === 'whiteboard:join');
		expect(server.later).toHaveLength(1);
		boardStore.addElement(rect('two'));
		boardStore.updateElement('one', { x: 5 } as Any);
		await wait(2100);
		expect(saves()).toBe(2);
		boardStore.deleteElements(['two']);
		boardStore.updateElement('one', { x: 0 } as Any);
		catchUp();
		await wait(2200);
		expect(ids()).toEqual(['old', 'one']);
		expect(kept('late').elements.map(({ id, x }: Any) => [id, x])).toEqual([['old', 0], ['one', 0]]);
		expect(dirty()).toBe(false);
	});

	test('nothing is lost when a live change is refused while a save is under way', async () => {
		connect();
		await open('live', [rect('old')]);
		boardStore.addElement(rect('one'));
		server.slow = true;
		await wait(2100);
		boardStore.addElement(rect('two'));
		server.later = server.later.filter(([event]) => event !== 'whiteboard:patch');
		socket.say('whiteboard:error', { boardId: 'channel:live', code: 'RESTRICTED', message: 'refused' });
		await wait(2100);
		// The save can still arrive. Another one would only take the line a second time.
		expect(saves()).toBe(1);
		// Somebody else saves first, so the first save is refused as well.
		others('live', (board) => board.elements.push(rect('theirs')));
		catchUp();
		await wait(2100);
		expect(ids(kept('live').elements)).toEqual(['old', 'one', 'theirs', 'two']);
		expect(dirty()).toBe(false);
	});

	test('a save the server dropped without a word is made again, also with nothing more drawn', async () => {
		connect();
		await open('dropped', [rect('old')]);
		server.answers = false;
		boardStore.addElement(rect('mine'));
		await wait(2100);
		expect(saves()).toBe(1);
		server.answers = true;
		await wait(10_100);
		expect(ids(kept('dropped').elements)).toEqual(['mine', 'old']);
		await wait(2100);
		expect(dirty()).toBe(false);
	});

	test('a large save is given the time it takes with one bar of signal before the server is asked for the board', async () => {
		connect();
		await open('large', [rect('old')]);
		const asked = () => socket.sent.filter(([event]: [string]) => event === 'whiteboard:join').length;
		server.slow = true;
		boardStore.addElement(rect('one', { type: 'text', text: 'x'.repeat(400_000) }));
		await wait(90_000);
		expect([saves(), asked()]).toEqual([1, 1]);
		await wait(20_000);
		expect([saves(), asked()]).toEqual([1, 2]);
		catchUp();
		await wait(2200);
		expect(ids(kept('large').elements)).toEqual(['old', 'one']);
		expect(dirty()).toBe(false);
	});

	test('one saved before the connection broke is not there twice', async () => {
		connect();
		await open('answer-lost', [rect('old')]);
		boardStore.addElement(rect('mine'));
		disconnect();
		others('answer-lost', (board) => board.elements.push(rect('mine')));
		connect();
		await wait(20);
		expect(ids()).toEqual(['mine', 'old']);
		expect(ids(kept('answer-lost').elements)).toEqual(['mine', 'old']);
	});

	test('where both changed the same thing, theirs stays, mine is put next to it, and that is said', async () => {
		connect();
		const { seen } = await open('both', [rect('note', { type: 'text', text: 'Tuesday' })]);
		disconnect();
		boardStore.updateElement('note', { text: 'Wednesday' } as Any);
		others('both', (board) => { board.elements[0].text = 'Thursday'; });
		connect();
		await wait(20);
		expect(kept('both').elements.map((one: Any) => one.text)).toEqual(['Thursday', 'Wednesday']);
		expect(seen).toEqual([1]);
	});

	test('a save that crossed with somebody else’s is put onto theirs', async () => {
		connect();
		await open('crossed', [rect('old')]);
		boardStore.addElement(rect('mine'));
		others('crossed', (board) => board.elements.push(rect('theirs')));
		await wait(2150);
		expect(ids(kept('crossed').elements)).toEqual(['mine', 'old', 'theirs']);
		expect(ids()).toEqual(['mine', 'old', 'theirs']);
		expect(dirty()).toBe(false);
	});

	test('leaving the board while away keeps what was drawn, and it is saved without coming back', async () => {
		connect();
		const { destroy } = await open('left', [rect('old')]);
		disconnect();
		boardStore.addElement(rect('mine'));
		let asked = 0;
		windowEvents.get('beforeunload')?.({ preventDefault: () => { asked += 1; } });
		expect(asked).toBe(1);
		destroy();
		boardStore.reset();
		await open('elsewhere', [rect('other board')]);
		connect();
		await wait(20);
		expect(ids(kept('left').elements)).toEqual(['mine', 'old']);
		expect(ids(kept('elsewhere').elements)).toEqual(['other board']);
		expect(ids()).toEqual(['other board']);
		expect(socket.sent.some(([event, payload]: [string, Any]) => event === 'whiteboard:leave' && payload.boardId === 'channel:left')).toBe(true);
	});

	test('coming back to the board before the connection does shows and saves it', async () => {
		connect();
		const { destroy } = await open('back', [rect('old')]);
		disconnect();
		boardStore.addElement(rect('mine'));
		destroy();
		boardStore.reset();
		await open('back');
		expect(ids()).toEqual(['mine', 'old']);
		connect();
		await wait(20);
		expect(ids(kept('back').elements)).toEqual(['mine', 'old']);
	});

	test('another account does not get it', async () => {
		connect();
		const { destroy } = await open('account', [rect('old')]);
		disconnect();
		boardStore.addElement(rect('mine'));
		destroy();
		currentUser.set({ id: 's2', dbUserId: 2 });
		await open('account');
		connect();
		await wait(20);
		expect(ids()).toEqual(['old']);
		expect(ids(kept('account').elements)).toEqual(['old']);
		currentUser.set({ id: 's1', dbUserId: 1 });
	});

	test('a board opened a second time goes on when the first view of it closes', async () => {
		connect();
		const { destroy } = await open('twice', [rect('old')]);
		await open('twice');
		destroy();
		boardStore.addElement(rect('mine'));
		await wait(2100);
		expect(ids(kept('twice').elements)).toEqual(['mine', 'old']);
	});

	test('a refused save is not sent over and over', async () => {
		connect();
		const { seen } = await open('refused', [rect('old')]);
		server.refuses = 'READ_ONLY';
		boardStore.addElement(rect('mine'));
		await wait(30_000);
		// Once more, after asking the server who may draw here now. Then it waits for the next change.
		expect(saves()).toBe(2);
		expect(seen).toEqual(['READ_ONLY']);
		expect(ids()).toEqual(['mine', 'old']);
	});

	test('what is too much for now is saved later by itself', async () => {
		connect();
		await open('later', [rect('old')]);
		server.refuses = 'too_much_written';
		boardStore.addElement(rect('mine'));
		await wait(110_000);
		expect(saves()).toBe(1);
		await wait(130_000);
		expect(saves()).toBe(2);
		server.refuses = '';
		await wait(130_000);
		expect(ids(kept('later').elements)).toEqual(['mine', 'old']);
		expect(dirty()).toBe(false);
	});
});
