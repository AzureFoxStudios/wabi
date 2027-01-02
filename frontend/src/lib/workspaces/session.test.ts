/**
 * What happens to work the server doesn't take. The loop behind it carries documents, spreadsheets and
 * presentations, and it runs on lines where every byte counts: here against a server, a browser database
 * and a clock in memory.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { get, writable } from 'svelte/store';
import * as Y from 'yjs';
import type { ArtifactKind, Meta, ProtectedRange, Scope } from './bridge';

mock.module('$lib/notes/scope', () => ({ notebookOwner: writable({ owner: null }), captureNotebookOwner: async () => ({ scopeId: 'account', isCurrent: () => true }) }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => 'https://community.test', activeServerUrl: writable('https://community.test') }));
mock.module('$lib/authSession', () => ({ getAuthToken: () => 'token', onSignedOutHere: () => () => {} }));
mock.module('$lib/api/authRefresh', () => ({ tryRefresh: async () => false }));
const { createArtifact, from64, listLocal, makePrivateCopy, onCommitted, openArtifact, to64 } = await import('./session');
const { installOutbox, noteWaiting, waitingFiles } = await import('./waiting');
const { connected } = await import('$lib/socketConnectionState');
type Session = Awaited<ReturnType<typeof createArtifact>>;

const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, now: Date.now, fetch: globalThis.fetch };
const globals = ['window', 'document', 'navigator', 'indexedDB', 'BroadcastChannel', 'localStorage', 'IDBKeyRange'] as const;
const before = globals.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
const scope: Scope = { scopeId: 'account', server: 'https://community.test', isCurrent: () => true };

/** Time that passes when a test says so, one timer after the other. */
const clock = {
	now: 1_800_000_000_000, last: 0, due: new Map<number, { at: number; run: () => void }>(),
	async pass(ms: number) {
		const end = clock.now + ms;
		for (;;) {
			await new Promise((resolve) => setImmediate(resolve));
			const next = [...clock.due].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
			if (!next) break;
			clock.due.delete(next[0]);
			clock.now = Math.max(clock.now, next[1].at);
			next[1].run();
		}
		clock.now = end;
	}
};
/** Just enough of a browser database for session.ts. */
const disk = { full: false, stores: {} as Record<string, Map<string, unknown>> };
function transaction(name: string) {
	const store = disk.stores[name] ??= new Map();
	let open = 0, over = false;
	/** Every row, one after the other. */
	const openCursor = (scopeId?: string) => {
		const rows = [...store.values()].filter((row) => !scopeId || (row as { scopeId: string }).scopeId === scopeId);
		const request = ask(() => rows.length ? { value: structuredClone(rows.shift()), continue: () => ask(() => { request.result = rows.length ? { ...(request.result as object), value: structuredClone(rows.shift()) } : null; request.onsuccess(); }) } : null);
		return request;
	};
	const tx = {
		error: null as unknown, oncomplete: () => {}, onabort: () => {},
		abort() { over = true; queueMicrotask(() => tx.onabort()); },
		objectStore: () => ({
			openCursor: () => openCursor(), index: () => ({ openCursor }),
			get: (key: string) => ask(() => structuredClone(store.get(key))),
			put: (value: { key: string }) => ask(() => { if (disk.full) { tx.error = new DOMException('Full', 'QuotaExceededError'); tx.abort(); } else store.set(value.key, structuredClone(value)); })
		})
	};
	function ask(work: () => unknown) {
		const request = { result: undefined as unknown, onsuccess: () => {} };
		open++;
		queueMicrotask(() => {
			if (over) return;
			request.result = work();
			if (!over) request.onsuccess();
			open--;
			queueMicrotask(() => { if (!open && !over) { over = true; tx.oncomplete(); } });
		});
		return request;
	}
	return tx;
}
/** Whether something of this change would wait for something the file doesn't have. */
function builds(file: Y.Doc, update: Uint8Array) {
	const doc = new Y.Doc();
	Y.applyUpdate(doc, Y.encodeStateAsUpdate(file));
	Y.applyUpdate(doc, update);
	const waits = !!doc.store.pendingStructs || !!doc.store.pendingDs;
	doc.destroy();
	return waits;
}
/** A server with one file: it takes an update or refuses all of it, like the real one. */
const server = {
	doc: new Y.Doc(), meta: {} as Meta, refuses: 0, code: undefined as string | undefined, answers: 0, asked: [] as { at: number; update: boolean; keepalive?: boolean }[],
	/** What the owner does from another device. */
	freeze() { Object.assign(server.meta, { mode: 'snapshot', generation: server.meta.generation + 1 }); server.meta.revision++; },
	resume() { Object.assign(server.meta, { mode: 'live', generation: server.meta.generation + 1 }); server.meta.revision++; },
	publishFromElsewhere(key: string, value: string) { server.write(key, value); server.meta.sequence++; },
	piles: () => server.asked.filter((ask) => ask.update).length,
	/** Somebody else's change. */
	write(key: string, value: string) { server.doc.getMap('data').set(key, value); server.meta.revision++; },
	async fetch(url: string, init: { body: string; keepalive?: boolean }) {
		if (url.endsWith('/capabilities')) return { ok: true, status: 200, headers: { get: () => null }, body: null, text: async () => '{"textCounts":"characters"}' };
		const { id, kind, mode, vector, update, state, generation, publish, baseSequence } = JSON.parse(init.body), { meta } = server;
		const answer = (status: number, value: unknown) => ({ ok: status < 400, status, headers: { get: () => null }, body: null, text: async () => JSON.stringify(value) });
		if (url.endsWith('/artifacts')) Object.assign(meta, { id, kind, mode });
		else server.asked.push({ at: clock.now, update: !!update, keepalive: init.keepalive });
		if (server.answers === -1) throw new TypeError('Failed to fetch');
		if (server.answers) return answer(server.answers, { error: 'The words of the server' });
		if (update && server.refuses) return answer(server.refuses, { error: 'Workbook contains an unsupported field', code: server.code });
		if (update && !url.endsWith('/artifacts')) {
			if (!['owner', 'editor'].includes(meta.role)) return answer(403, { error: 'Editing is not permitted' });
			if (generation !== meta.generation) return answer(409, { error: 'Editing mode changed' });
			if (meta.mode === 'snapshot' && (meta.role !== 'owner' || !publish || baseSequence !== meta.sequence)) return answer(409, { error: 'Publishing requires the current snapshot revision' });
		}
		if (update && builds(server.doc, from64(update))) return answer(424, { error: 'This change builds on something this server never got' });
		if (update) { Y.applyUpdate(server.doc, from64(update)); server.meta.revision++; server.meta.sequence++; }
		return answer(200, { meta: { ...server.meta }, reviews: [], accepted: !!update, delta: to64(Y.encodeStateAsUpdate(server.doc, vector ? from64(vector) : undefined)), ...(state ? { state: to64(Y.encodeStateVector(server.doc)) } : {}) });
	}
};
const browser = { online: true, hidden: false };
const stored = new Map<string, string>();
const page = new EventTarget();
const channels = new Set<Bus>();
/** Reaches every other channel, this window's too. */
class Bus {
	onmessage: ((event: { data: unknown }) => void) | null = null;
	constructor() { channels.add(this); }
	postMessage(data: unknown) { for (const other of channels) if (other !== this) queueMicrotask(() => other.onmessage?.({ data })); }
	close() { channels.delete(this); }
}

beforeAll(() => {
	const window = new EventTarget();
	const values: Record<(typeof globals)[number], unknown> = {
		window, document: Object.defineProperty(page, 'hidden', { get: () => browser.hidden }), navigator: { get onLine() { return browser.online; } }, BroadcastChannel: Bus,
		localStorage: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value); } }, IDBKeyRange: { only: (key: string) => key },
		indexedDB: { databases: async () => [{ name: 'wabi-workspace-artifacts-v1' }], open() { const request = { result: { transaction }, onsuccess: () => {} }; queueMicrotask(() => request.onsuccess()); return request; } }
	};
	for (const name of globals) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: values[name] });
	globalThis.setTimeout = ((run: () => void, ms = 0) => { clock.due.set(++clock.last, { at: clock.now + ms, run }); return clock.last; }) as unknown as typeof setTimeout;
	globalThis.clearTimeout = ((id: number) => { clock.due.delete(id); }) as unknown as typeof clearTimeout;
	Date.now = () => clock.now;
	globalThis.fetch = server.fetch as unknown as typeof fetch;
});
afterAll(() => {
	for (const [name, descriptor] of before) { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete (globalThis as Record<string, unknown>)[name]; }
	Object.assign(globalThis, { setTimeout: real.setTimeout, clearTimeout: real.clearTimeout, fetch: real.fetch });
	Date.now = real.now;
});

let session: Session;
beforeEach(() => {
	server.doc.destroy();
	Object.assign(server, { doc: new Y.Doc(), refuses: 0, code: undefined, answers: 0, asked: [] });
	server.meta = { id: '', kind: 'sheets', format: 'native', title: 'Budget', mode: 'live', generation: 1, accessRevision: 1, sequence: 1, revision: 1, ownerUserId: 1, role: 'owner', grants: null, channelId: null, channelRole: 'viewer', updatedAt: 0, protectedRanges: [] };
	Object.assign(disk, { full: false, stores: {} });
	Object.assign(browser, { online: true, hidden: false });
	stored.clear();
	connected.set(false);
});
afterEach(async () => { disk.full = false; await session.close(true); clock.due.clear(); });
/** A file that both sides have, and a clean count. */
async function shared(kind: ArtifactKind = 'sheets') {
	session = await createArtifact(scope, kind, 'Budget', () => {});
	await session.publish('live');
	await clock.pass(3000);
	expect(state()).toMatchObject({ trouble: null, status: 'Synced to this server' });
	server.asked.length = 0;
}
const type = (key: string, value = 'mine') => session.doc.transact(() => session.data.set(key, value), session.origin);
const state = () => get(session.state);
const waiting = () => Object.keys(session.record.pending).length;
const onServer = () => server.doc.getMap('data').toJSON();
const MINUTE = 60_000;
/** The same with another line in between. */
async function over(line: (url: string, init: { body: string }) => Promise<unknown>, work: () => Promise<unknown>) {
	globalThis.fetch = line as unknown as typeof fetch;
	try { await work(); } finally { globalThis.fetch = server.fetch as unknown as typeof fetch; }
}

describe('work a server refuses', () => {
	for (const kind of ['document', 'sheets', 'present'] as const) test(`${kind}: the same is not offered again every second`, async () => {
		await shared(kind);
		server.refuses = 400;
		type('a');
		await clock.pass(9 * MINUTE);
		expect(server.piles()).toBe(2);
		expect(state()).toMatchObject({ trouble: 'refused', status: 'Needs attention' });
		expect(waiting()).toBe(1);
	});
	test('what others write still arrives', async () => {
		await shared();
		server.refuses = 400;
		type('a');
		await clock.pass(5000);
		server.write('b', 'theirs');
		await clock.pass(2000);
		expect(session.data.get('b')).toBe('theirs');
		expect(state().trouble).toBe('refused');
	});
	test('asking how the file stands now gets an answer, whether the refusal is old or just comes', async () => {
		await shared();
		server.refuses = 400;
		type('a');
		server.write('b', 'theirs');
		await session.look();
		expect([session.data.get('b'), server.piles()]).toEqual(['theirs', 1]);
		server.write('b', 'theirs again');
		await session.look();
		expect([session.data.get('b'), server.piles(), state().trouble]).toEqual(['theirs again', 1, 'refused']);
		// No line, no answer, and no second wait.
		server.answers = -1; server.asked.length = 0;
		expect(await session.look().then(() => 'through', () => 'no answer')).toBe('no answer');
		expect(server.asked.length).toBe(1);
	});
	test('a new change is worth a new try, and somebody who types on does not fill the line with tries', async () => {
		await shared();
		server.refuses = 400;
		type('a');
		await clock.pass(3000);
		type('b');
		await clock.pass(4000);
		expect(server.piles()).toBe(2);
		for (let second = 0; second < 300; second++) { type('c', String(second)); await clock.pass(1000); }
		expect(server.piles()).toBeLessThan(18);
	});
	test('undoing it is enough: the rest goes out by itself, once', async () => {
		await shared();
		server.refuses = 400;
		type('bad');
		await clock.pass(3000);
		server.refuses = 0;
		type('good');
		await clock.pass(5000);
		expect(onServer()).toEqual({ bad: 'mine', good: 'mine' });
		expect(server.piles()).toBe(2);
		expect(state()).toMatchObject({ trouble: null, error: null, status: 'Synced to this server' });
		expect(waiting()).toBe(0);
	});
	test('a server that comes back takes everything at once, without anybody pressing anything', async () => {
		await shared();
		server.refuses = 400;
		type('a');
		await clock.pass(3000);
		type('b');
		await clock.pass(3000);
		const tries = server.piles();
		// It goes down for the update …
		server.answers = -1;
		await clock.pass(5000);
		// … and the new one takes it.
		Object.assign(server, { answers: 0, refuses: 0 });
		await clock.pass(35_000);
		expect(onServer()).toEqual({ a: 'mine', b: 'mine' });
		expect(server.piles()).toBe(tries + 1);
		expect(state().trouble).toBeNull();
	});
	test('a question lost now and then is no reason to send the refused pile again', async () => {
		await shared();
		server.refuses = 400;
		type('a');
		await clock.pass(3000);
		server.asked.length = 0;
		let questions = 0;
		await over(async (url, init) => { if (++questions % 10 === 0) throw new TypeError('Failed to fetch'); return server.fetch(url, init); }, () => clock.pass(30 * MINUTE));
		expect(questions).toBeGreaterThan(100);
		expect(server.piles()).toBeLessThan(8);
	});
	test('Retry sends it at once, and so does opening the file again', async () => {
		await shared();
		server.refuses = 400;
		type('a');
		await clock.pass(3000);
		await expect(session.sync()).rejects.toMatchObject({ status: 400 });
		expect(server.piles()).toBe(2);
		server.refuses = 0;
		await session.close();
		session = await openArtifact(scope, session.id, 'sheets');
		await clock.pass(1000);
		expect(onServer()).toEqual({ a: 'mine' });
	});
	test('more than the server takes in one go is not sent again with every change', async () => {
		await shared();
		server.refuses = 413;
		type('a');
		await clock.pass(3000);
		for (let second = 0; second < 120; second++) { type('b', String(second)); await clock.pass(1000); }
		expect(server.piles()).toBe(1);
	});
	for (const [status, code, trouble] of [[429, 'too_much_written', 'hour'], [507, 'server_full', 'full']] as const) {
		test(`${code}: a frozen file that could not be published says so once, and waits for the next press`, async () => {
			await shared();
			server.freeze();
			await clock.pass(3000);
			type('a');
			await clock.pass(3000);
			Object.assign(server, { refuses: status, code });
			await expect(session.sync(true)).rejects.toMatchObject({ code });
			await clock.pass(MINUTE);
			expect(state()).toMatchObject({ trouble: null, waiting: 'unpublished' });
			expect(server.piles()).toBe(1);
			server.refuses = 0;
			await session.sync(true);
			expect(onServer()).toEqual({ a: 'mine' });
		});
		test(`${code}: the pauses between two tries get longer`, async () => {
			await shared();
			Object.assign(server, { refuses: status, code });
			type('a');
			await clock.pass(30 * MINUTE);
			expect(server.piles()).toBeGreaterThan(4);
			expect(server.piles()).toBeLessThan(12);
		});
		test(`${code}: what others write still arrives, and the work goes out by itself when there is room`, async () => {
			await shared();
			Object.assign(server, { refuses: status, code });
			type('a');
			await clock.pass(5000);
			server.write('b', 'theirs');
			await clock.pass(2000);
			expect(session.data.get('b')).toBe('theirs');
			expect(state()).toMatchObject({ trouble, status: 'Needs attention' });
			for (let second = 0; second < 40; second++) { type('c', String(second)); await clock.pass(1000); }
			expect(server.piles()).toBe(1);
			server.refuses = 0;
			await clock.pass(MINUTE);
			expect(onServer()).toEqual({ a: 'mine', b: 'theirs', c: '39' });
			expect(state()).toMatchObject({ trouble: null, error: null, status: 'Synced to this server' });
		});
	}
	test('a protected range: it goes out when the owner removes the protection', async () => {
		await shared();
		const range: ProtectedRange = { id: 'range', sheetId: 'sheet', rows: ['row'], columns: ['column'], label: '' };
		Object.assign(server.meta, { role: 'editor', protectedRanges: [range] });
		await clock.pass(3000);
		server.refuses = 403;
		type('a');
		await clock.pass(3000);
		expect(state().trouble).toBe('protected');
		server.refuses = 0;
		server.meta.protectedRanges = [];
		await clock.pass(5000);
		expect(onServer()).toEqual({ a: 'mine' });
		expect(state().trouble).toBeNull();
	});
	test('somebody who may only read any more keeps what they typed, and keeps getting the rest', async () => {
		await shared();
		server.meta.role = 'viewer';
		type('a');
		server.refuses = 403;
		await clock.pass(5000);
		expect(state().trouble).toBe('readonly');
		expect(waiting()).toBe(1);
		const tries = server.piles();
		server.write('b', 'theirs');
		await clock.pass(9 * MINUTE);
		expect(session.data.get('b')).toBe('theirs');
		expect(server.piles()).toBe(tries);
	});
});

describe('a line that comes and goes', () => {
	test('one lost question is no news, and nobody asks every second into the void', async () => {
		await shared();
		type('a');
		server.answers = -1;
		await clock.pass(3000);
		expect(state().trouble).toBeNull();
		await clock.pass(30_000);
		expect(state()).toMatchObject({ trouble: 'later', status: 'Needs attention' });
		server.asked.length = 0;
		await clock.pass(10 * MINUTE);
		expect(server.asked.length).toBeLessThan(25);
		server.answers = 0;
		await clock.pass(31_000);
		expect(onServer()).toEqual({ a: 'mine' });
		expect(state()).toMatchObject({ trouble: null, status: 'Synced to this server' });
	});
	test('offline shows as offline, not as trouble, and the first sign of a connection is used', async () => {
		await shared();
		browser.online = false;
		server.answers = -1;
		type('a');
		await clock.pass(5 * MINUTE);
		expect(state()).toMatchObject({ trouble: null, status: 'Offline · changes saved here' });
		browser.online = true;
		server.answers = 0;
		(globalThis.window as unknown as EventTarget).dispatchEvent(new Event('online'));
		await clock.pass(500);
		expect(onServer()).toEqual({ a: 'mine' });
	});
	test('an owner who writes on in a frozen file is not told about the line any more', async () => {
		await shared('document');
		server.freeze();
		await clock.pass(3000);
		server.answers = -1;
		await clock.pass(30_000);
		expect(state().trouble).toBe('later');
		type('a');
		server.answers = 0;
		await clock.pass(MINUTE);
		expect(state().trouble).toBeNull();
		expect(waiting()).toBe(1);
	});
	test('much at once goes out in pieces, in order, and a piece that gets lost costs only itself', async () => {
		await shared();
		server.answers = -1;
		const keys = Array.from({ length: 12 }, (_, index) => `k${index}`), sizes: number[] = [];
		for (const key of keys) type(key, key.padEnd(30_000, '.'));
		await clock.pass(3000);
		server.answers = 0;
		let pieces = 0;
		await over(async (url, init) => {
			const { update } = JSON.parse(init.body);
			if (update) { sizes.push(update.length); if (++pieces === 2) throw new TypeError('Failed to fetch'); }
			return server.fetch(url, init);
		}, () => clock.pass(MINUTE));
		expect(Object.keys(onServer()).sort()).toEqual([...keys].sort());
		expect(Math.max(...sizes)).toBeLessThan(140_000);
		expect(sizes.length).toBe(5);
		expect(state()).toMatchObject({ waiting: null, trouble: null, status: 'Synced to this server' });
	});
	test('Retry and leaving a file see all the pieces through', async () => {
		await shared();
		const keys = Array.from({ length: 8 }, (_, index) => `k${index}`);
		for (const key of keys) type(key, key.padEnd(30_000, '.'));
		await session.sync();
		expect(Object.keys(onServer())).toHaveLength(8);
		for (const key of keys) type(`${key}b`, key.padEnd(30_000, '.'));
		await session.close();
		await clock.pass(1000);
		expect(Object.keys(onServer())).toHaveLength(16);
	});
	test('after a no the undo travels with what it undoes', async () => {
		await shared();
		const refuse = async (url: string, init: { body: string }) => {
			const { update } = JSON.parse(init.body), after = new Y.Doc();
			if (update) { Y.applyUpdate(after, Y.encodeStateAsUpdate(server.doc)); Y.applyUpdate(after, from64(update)); }
			server.refuses = after.getMap('data').has('bad') ? 400 : 0;
			return server.fetch(url, init);
		};
		await over(refuse, async () => {
			type('bad', 'x'.repeat(80_000));
			for (const key of ['a', 'b', 'c']) type(key, 'y'.repeat(80_000));
			await clock.pass(5000);
			expect(state().trouble).toBe('refused');
			expect(onServer()).toEqual({});
			session.doc.transact(() => session.data.delete('bad'), session.origin);
			await clock.pass(MINUTE);
		});
		expect(Object.keys(onServer()).sort()).toEqual(['a', 'b', 'c']);
		expect(state().trouble).toBeNull();
	});
	/** Reads at most 2 MiB of one request, like the real one, and refuses a file that `bad` says is wrong. */
	const strict = (sizes: number[], bad: (data: Record<string, unknown>) => boolean = () => false) => async (url: string, init: { body: string }) => {
		const { update } = JSON.parse(init.body), after = new Y.Doc();
		if (update) { sizes.push(init.body.length); Y.applyUpdate(after, Y.encodeStateAsUpdate(server.doc)); Y.applyUpdate(after, from64(update)); }
		server.refuses = init.body.length > 2 * 1024 * 1024 ? 413 : update && bad(after.getMap('data').toJSON()) ? 400 : 0;
		return server.fetch(url, init);
	};
	test('a piece that is only wrong without the next one goes out with it, at once', async () => {
		await shared();
		const sizes: number[] = [];
		await over(strict(sizes, (data) => 'cell' in data && !('row' in data)), async () => {
			server.answers = -1;
			type('cell', 'x'.repeat(80_000)); type('row', 'x'.repeat(80_000));
			await clock.pass(1000);
			server.answers = 0;
			await clock.pass(6000);
		});
		expect(Object.keys(onServer()).sort()).toEqual(['cell', 'row']);
		expect(sizes.length).toBeLessThanOrEqual(4);
		expect(state().trouble).toBeNull();
	});
	test('more than one request holds was refused and taken back: the rest goes out', async () => {
		await shared();
		const sizes: number[] = [];
		await over(strict(sizes, (data) => 'bad' in data), async () => {
			type('bad');
			await clock.pass(2000);
			for (let index = 0; index < 30; index++) type(`k${index}`, 'x'.repeat(90_000));
			type('rest');
			await clock.pass(MINUTE);
			expect(state().trouble).toBe('refused');
			session.doc.transact(() => { for (const key of ['bad', ...Array.from({ length: 30 }, (_, index) => `k${index}`)]) session.data.delete(key); }, session.origin);
			await clock.pass(6 * MINUTE);
		});
		expect(onServer()).toEqual({ rest: 'mine' });
		expect(state()).toMatchObject({ trouble: null, waiting: null });
		expect(sizes.at(-1)).toBeLessThan(20_000);
	});
	test('a server that takes a whole file at once gets a refused pile at once', async () => {
		await shared();
		const sizes: number[] = [];
		await over(async (url, init) => {
			if (!init.body) return server.fetch(url, init);
			const { update } = JSON.parse(init.body), after = new Y.Doc();
			if (update) { sizes.push(init.body.length); Y.applyUpdate(after, Y.encodeStateAsUpdate(server.doc)); Y.applyUpdate(after, from64(update)); }
			// Only the last one makes it right.
			server.refuses = update && !after.getMap('data').has('k29') ? 400 : 0;
			return server.fetch(url, init);
		}, async () => {
			server.answers = -1;
			for (let index = 0; index < 30; index++) type(`k${index}`, 'x'.repeat(90_000));
			await clock.pass(1000);
			server.answers = 0;
			await clock.pass(6000);
		});
		expect(Object.keys(onServer())).toHaveLength(30);
		expect(state()).toMatchObject({ trouble: null, waiting: null });
		expect(sizes.at(-1)).toBeGreaterThan(3_000_000);
	});
	test('"Redo" of a large paste, and sharing again, go out in pieces too', async () => {
		await shared();
		const sizes: number[] = [], keys = Array.from({ length: 2000 }, (_, index) => `k${index}`);
		session.doc.transact(() => { for (const key of keys) session.data.set(key, { input: key.padEnd(200, '.') }); }, session.origin);
		await over(strict(sizes), async () => {
			await clock.pass(5000);
			session.undo.undo();
			await clock.pass(5000);
			expect(onServer()).toEqual({});
			session.undo.redo();
			await session.publish('live');
		});
		expect(Object.keys(onServer())).toHaveLength(2000);
		expect(Math.max(...sizes)).toBeLessThan(140_000);
		expect(onServer()).toEqual(session.data.toJSON());
		// Nothing stands doubled, and the others can write on.
		server.write('k7', 'theirs');
		await clock.pass(3000);
		expect(session.data.get('k7')).toBe('theirs');
	});
	test('a closed file keeps its new name in the list until the name has arrived, and an old no is forgotten', async () => {
		await shared();
		const stop = installOutbox();
		server.refuses = 400;
		type('bad');
		await session.close();
		connected.set(true);
		await clock.pass(10_000);
		connected.set(false);
		server.refuses = 0;
		session = await openArtifact(scope, session.id, 'sheets');
		await clock.pass(3000);
		expect(state().waiting).toBeNull();
		server.answers = -1;
		type('a', 'x'.repeat(90_000)); type('b', 'x'.repeat(90_000));
		session.doc.transact(() => { const title = session.doc.getText('title'); title.delete(0, title.length); title.insert(0, 'New name'); }, session.origin);
		await session.close();
		await clock.pass(1000);
		server.answers = 0;
		let pieces = 0;
		const names = async () => (await listLocal(scope, 'sheets')).map((row) => row.title);
		await over(async (url, init) => {
			if (JSON.parse(init.body).update && ++pieces > 1) throw new TypeError('Failed to fetch');
			return server.fetch(url, init);
		}, async () => { connected.set(true); await clock.pass(6000); expect(pieces).toBe(2); expect(await names()).toEqual(['New name']); });
		stop();
	});
	test('a server that asks for a moment gets the rest a moment later, also from a closed file', async () => {
		await shared();
		const stop = installOutbox();
		server.answers = -1;
		for (let index = 0; index < 45; index++) type(`k${index}`, 'x'.repeat(90_000));
		await session.close();
		await clock.pass(1000);
		server.answers = 0;
		let left = 20, at = clock.now;
		await over(async (url, init) => {
			left = Math.min(20, left + Math.floor((clock.now - at) / 100));
			at = clock.now;
			if (left < 1) return { ok: false, status: 429, headers: { get: () => null }, body: null, text: async () => '{"error":"Too many requests"}' };
			left--;
			return server.fetch(url, init);
		}, async () => { connected.set(true); await clock.pass(30_000); });
		expect(Object.keys(onServer())).toHaveLength(45);
		stop();
	});
	test('Retry also sends what was typed while a question was on its way', async () => {
		await shared();
		let go = () => {};
		await over(async (url, init) => { await new Promise<void>((resolve) => { go = resolve; }); return server.fetch(url, init); }, async () => {
			await clock.pass(1500);
			type('late');
			await session.flush();
		});
		const synced = session.sync();
		await new Promise((resolve) => setImmediate(resolve));
		go();
		await synced;
		expect(onServer()).toEqual({ late: 'mine' });
	});
	test('a sign-in that ran out does not end it', async () => {
		await shared();
		type('a');
		server.answers = 401;
		await clock.pass(4000);
		expect(state().trouble).toBeNull();
		await clock.pass(MINUTE);
		expect(state().trouble).toBe('signin');
		server.answers = 0;
		await clock.pass(31_000);
		expect(onServer()).toEqual({ a: 'mine' });
		expect(state().trouble).toBeNull();
	});
	test('access that is taken away and given back: asked now and then, and then everything goes out', async () => {
		await shared();
		type('a');
		server.answers = 404;
		await clock.pass(3000);
		expect(state().trouble).toBe('gone');
		server.asked.length = 0;
		await clock.pass(10 * MINUTE);
		expect(server.asked.length).toBeLessThan(25);
		expect(waiting()).toBe(1);
		server.answers = 0;
		await clock.pass(31_000);
		expect(onServer()).toEqual({ a: 'mine' });
		expect(state()).toMatchObject({ trouble: null, status: 'Synced to this server' });
	});
	test('a full device says so until it can save again', async () => {
		await shared();
		disk.full = true;
		type('a');
		await clock.pass(3000);
		expect(state().trouble).toBe('device');
		disk.full = false;
		await clock.pass(3000);
		expect(state().trouble).toBeNull();
		expect(onServer()).toEqual({ a: 'mine' });
	});
});

describe('a file its owner freezes', () => {
	const look = (hidden: boolean) => { browser.hidden = hidden; page.dispatchEvent(new Event('visibilitychange')); };
	async function asEditor() { await shared('document'); server.meta.role = 'editor'; server.meta.revision++; await clock.pass(3000); }

	test('an editor can’t write into it, sees what the owner publishes, and goes on when it is opened again', async () => {
		await asEditor();
		expect(session.editable).toBe(true);
		server.freeze();
		await clock.pass(3000);
		expect(session.editable).toBe(false);
		expect(state().trouble).toBeNull();
		server.publishFromElsewhere('b', 'theirs');
		await clock.pass(3000);
		expect(session.data.get('b')).toBe('theirs');
		server.resume();
		await clock.pass(3000);
		expect(session.editable).toBe(true);
	});
	test('what an editor typed just before stays, says so, and goes out when it is opened again', async () => {
		await asEditor();
		type('a');
		server.freeze();
		await clock.pass(3000);
		expect(state()).toMatchObject({ trouble: null, waiting: 'unsent', status: 'Saved here · waiting to sync' });
		expect(onServer()).toEqual({});
		// One try against the old rules, then only questions.
		await clock.pass(10 * MINUTE);
		expect(server.piles()).toBe(1);
		server.publishFromElsewhere('b', 'theirs');
		server.resume();
		await clock.pass(5000);
		expect(onServer()).toEqual({ a: 'mine', b: 'theirs' });
		expect(state()).toMatchObject({ waiting: null, status: 'Synced to this server' });
	});
	test('it was frozen and opened again while somebody was away: their work still goes out', async () => {
		await asEditor();
		browser.online = false;
		server.answers = -1;
		type('a');
		await clock.pass(5000);
		server.freeze();
		server.resume();
		Object.assign(server, { answers: 0 });
		browser.online = true;
		await clock.pass(31_000);
		expect(onServer()).toEqual({ a: 'mine' });
		expect(state().trouble).toBeNull();
	});
	test('the owner’s draft stays on the device until they publish it', async () => {
		await shared('document');
		server.freeze();
		await clock.pass(3000);
		type('a');
		await clock.pass(5000);
		expect(state()).toMatchObject({ trouble: null, waiting: 'unpublished', status: 'Saved here · not published yet' });
		await session.sync();
		expect(onServer()).toEqual({});
		await session.sync(true);
		expect(onServer()).toEqual({ a: 'mine' });
		expect(state()).toMatchObject({ waiting: null, status: 'Synced to this server' });
	});
	test('the owner publishes on one computer and then on the other', async () => {
		await shared('document');
		server.freeze();
		await clock.pass(3000);
		type('a');
		await clock.pass(3000);
		server.publishFromElsewhere('b', 'from the other computer');
		await session.sync(true);
		expect(onServer()).toEqual({ a: 'mine', b: 'from the other computer' });
		type('c');
		await clock.pass(3000);
		server.publishFromElsewhere('b', 'once more');
		await clock.pass(3000);
		expect(session.data.get('b')).toBe('once more');
		await session.sync(true);
		expect(onServer()).toEqual({ a: 'mine', b: 'once more', c: 'mine' });
	});
	test('somebody who looks away sends their last words at once, and sees the others’ at once when they come back', async () => {
		await asEditor();
		server.asked.length = 0;
		type('a');
		look(true);
		await clock.pass(10);
		expect(onServer()).toEqual({ a: 'mine' });
		expect(server.asked).toMatchObject([{ update: true, keepalive: true }]);
		server.write('b', 'theirs');
		await clock.pass(1000);
		look(false);
		await clock.pass(200);
		expect(session.data.get('b')).toBe('theirs');
	});
});

/** The server was set back to a copy from before this device's work. */
describe('a server that lost something', () => {
	const older = (work: () => void) => { const doc = new Y.Doc(); Y.applyUpdate(doc, Y.encodeStateAsUpdate(server.doc)); return () => { server.doc.destroy(); server.doc = doc; work(); }; };

	test('gets it back with the next change, and nobody else loses anything', async () => {
		await shared();
		const restore = older(() => server.write('c', 'theirs'));
		type('a');
		await clock.pass(3000);
		expect(onServer()).toEqual({ a: 'mine' });
		restore();
		type('b');
		await clock.pass(3000);
		expect(onServer()).toEqual({ a: 'mine', b: 'mine', c: 'theirs' });
		expect(session.data.toJSON()).toEqual({ a: 'mine', b: 'mine', c: 'theirs' });
		expect(state()).toMatchObject({ trouble: null, status: 'Synced to this server' });
		// Afterwards only the change itself goes out again.
		const sent = server.piles();
		type('d');
		await clock.pass(3000);
		expect(server.piles()).toBe(sent + 1);
		expect(onServer()).toMatchObject({ d: 'mine' });
	});
	test('also from a file that is closed', async () => {
		await shared('document');
		const restore = older(() => {}), uninstall = installOutbox();
		type('a');
		await clock.pass(3000);
		restore();
		browser.online = false;
		server.answers = -1;
		type('b');
		await clock.pass(1000);
		await session.close();
		server.answers = 0;
		browser.online = true;
		connected.set(true);
		await clock.pass(6000);
		uninstall();
		expect(onServer()).toEqual({ a: 'mine', b: 'mine' });
		expect(waitingFiles('account')).toEqual([]);
	});
	test('what waits on this device for something that never came stays out of it, of a copy and of a new shared file', async () => {
		await shared();
		const restore = older(() => {}), gone = new Y.Doc();
		gone.getMap('data').set('first', 'never came');
		const before = Y.encodeStateVector(gone);
		gone.getMap('data').set('second', 'waits');
		Y.applyUpdate(session.doc, Y.encodeStateAsUpdate(gone, before), 'remote');
		expect(session.doc.store.pendingStructs).not.toBeNull();
		type('a');
		await clock.pass(3000);
		restore();
		type('b');
		await clock.pass(3000);
		expect(onServer()).toEqual({ a: 'mine', b: 'mine' });
		expect(state()).toMatchObject({ trouble: null, status: 'Synced to this server' });
		const copy = await makePrivateCopy(session);
		expect(copy.doc.store.pendingStructs).toBeNull();
		expect(copy.data.toJSON()).toEqual({ a: 'mine', b: 'mine' });
		Y.applyUpdate(copy.doc, Y.encodeStateAsUpdate(gone, before), 'remote');
		let first = new Uint8Array();
		await over(async (url, init) => { if (url.endsWith('/artifacts')) first = from64(JSON.parse(init.body).update); return server.fetch(url, init); }, () => copy.publish('snapshot'));
		expect(first.length).toBeGreaterThan(0);
		expect(builds(new Y.Doc(), first)).toBe(false);
		await copy.close(true);
	});
	test('also what another window of this browser stored a moment ago', async () => {
		await shared();
		const restore = older(() => {});
		type('a');
		await clock.pass(3000);
		restore();
		browser.online = false;
		server.answers = -1;
		// The other window: it kept a change on this device, and this one hears of it.
		const files = disk.stores.artifacts, row = structuredClone(files.get(session.record.key)) as typeof session.record;
		const other = new Y.Doc();
		Y.applyUpdate(other, row.update);
		const before = Y.encodeStateVector(other);
		other.getMap('data').set('b', 'other window');
		row.pending = { ...row.pending, theirs: Y.encodeStateAsUpdate(other, before) };
		row.update = Y.encodeStateAsUpdate(other);
		files.set(row.key, row);
		new Bus().postMessage(row.key);
		await clock.pass(500);
		// It doesn't stand on anything by itself, so what this window has decides what goes out.
		expect(session.data.toJSON()).toEqual({ a: 'mine', b: 'other window' });
		expect(waiting()).toBe(1);
		type('a', 'again');
		await clock.pass(500);
		server.answers = 0;
		browser.online = true;
		await clock.pass(MINUTE);
		expect(onServer()).toEqual({ a: 'again', b: 'other window' });
		expect(waiting()).toBe(0);
	});
	test('another window’s work is ticked off only when it went out', async () => {
		await shared();
		const files = disk.stores.artifacts, row = structuredClone(files.get(session.record.key)) as typeof session.record;
		const other = new Y.Doc();
		Y.applyUpdate(other, row.update);
		const start = Y.encodeStateVector(other);
		other.getMap('data').set('first', 'lost on the way');
		const half = Y.encodeStateVector(other);
		other.getMap('data').set('second', 'other window');
		// Its first change never reached the server, though the page believes so.
		row.pending = { theirs: Y.encodeStateAsUpdate(other, half) };
		row.update = Y.encodeStateAsUpdate(other);
		expect(start).not.toEqual(half);
		files.set(row.key, row);
		new Bus().postMessage(row.key);
		await clock.pass(5000);
		expect(onServer()).toEqual({ first: 'lost on the way', second: 'other window' });
		expect(waiting()).toBe(0);
	});
	for (const elsewhere of [false, true]) test(`what another window writes meanwhile is not published along with it${elsewhere ? ', also when another device published first' : ''}`, async () => {
		await shared();
		const restore = older(() => {});
		type('a');
		await clock.pass(3000);
		server.freeze();
		await clock.pass(3000);
		type('b');
		await clock.pass(500);
		restore();
		let meanwhile = true;
		await over(async (url, init) => {
			// The server says what it has, and right then the other window keeps a draft of its own.
			if (JSON.parse(init.body).state && meanwhile) {
				meanwhile = false;
				if (elsewhere) server.publishFromElsewhere('d', 'theirs');
				const files = disk.stores.artifacts, row = structuredClone(files.get(session.record.key)) as typeof session.record, other = new Y.Doc();
				Y.applyUpdate(other, row.update);
				const before = Y.encodeStateVector(other);
				other.getMap('data').set('c', 'not yet');
				row.pending = { ...row.pending, theirs: Y.encodeStateAsUpdate(other, before) };
				row.update = Y.encodeStateAsUpdate(other);
				files.set(row.key, row);
				new Bus().postMessage(row.key);
				for (let turn = 0; turn < 50; turn++) await Promise.resolve();
			}
			return server.fetch(url, init);
		}, async () => { const published = session.publish('snapshot'); await clock.pass(3000); await published; });
		const theirs = elsewhere ? { d: 'theirs' } : {};
		expect(session.data.toJSON()).toEqual({ a: 'mine', b: 'mine', c: 'not yet', ...theirs });
		expect(onServer()).toEqual({ a: 'mine', b: 'mine', ...theirs });
		expect(waiting()).toBe(1);
		await session.publish('snapshot');
		expect(onServer()).toEqual({ a: 'mine', b: 'mine', c: 'not yet', ...theirs });
	});
	test('publishing that has to wait its turn takes what stood there when somebody asked', async () => {
		await shared();
		server.freeze();
		await clock.pass(3000);
		type('b');
		await clock.pass(500);
		let answer = () => {};
		const slow = new Promise<void>((resolve) => { answer = resolve; }), asked = server.asked.length;
		await over(async (url, init) => { const body = JSON.parse(init.body); if (!body.update && !body.state) await slow; return server.fetch(url, init); }, async () => {
			// A question of the page is still on its way over a weak line.
			await clock.pass(30_000);
			expect(server.asked.length).toBe(asked);
			const published = session.publish('snapshot');
			await clock.pass(100);
			const files = disk.stores.artifacts, row = structuredClone(files.get(session.record.key)) as typeof session.record, other = new Y.Doc();
			Y.applyUpdate(other, row.update);
			const before = Y.encodeStateVector(other);
			other.getMap('data').set('c', 'not yet');
			row.pending = { ...row.pending, theirs: Y.encodeStateAsUpdate(other, before) };
			row.update = Y.encodeStateAsUpdate(other);
			files.set(row.key, row);
			new Bus().postMessage(row.key);
			await clock.pass(100);
			answer();
			await clock.pass(100);
			await published;
		});
		expect(onServer()).toEqual({ b: 'mine' });
		expect(session.data.toJSON()).toEqual({ b: 'mine', c: 'not yet' });
		expect(waiting()).toBe(1);
	});
	test('a server that is asked too often gets it a moment later', async () => {
		await shared();
		const restore = older(() => {});
		type('a');
		await clock.pass(3000);
		restore();
		let busy = 12;
		await over(async (url, init) => busy-- % 2 ? server.fetch(url, init) : { ok: false, status: 429, headers: { get: () => null }, body: null, text: async () => '{"error":"Too many"}' }, async () => { type('b'); await clock.pass(MINUTE); });
		expect(onServer()).toEqual({ a: 'mine', b: 'mine' });
		expect(state()).toMatchObject({ trouble: null });
	});
	test('says so when even all of it is refused, and does not ask for ever', async () => {
		await shared();
		const restore = older(() => {});
		type('a');
		await clock.pass(3000);
		restore();
		server.asked.length = 0;
		await over(async (url, init) => {
			const asked = JSON.parse(init.body);
			return asked.update ? { ok: false, status: 424, headers: { get: () => null }, body: null, text: async () => { server.asked.push({ at: clock.now, update: true }); return '{"error":"Incomplete"}'; } } : server.fetch(url, init);
		}, async () => { type('b'); await clock.pass(MINUTE); });
		expect(state().trouble).toBe('refused');
		expect(waiting()).toBe(1);
		expect(server.piles()).toBeLessThan(5);
		await session.sync();
		expect(onServer()).toEqual({ a: 'mine', b: 'mine' });
	});
});

describe('files somebody closed too early', () => {
	let uninstall = () => {};
	afterEach(() => uninstall());

	test('the last words before closing still go out', async () => {
		await shared('document');
		type('a');
		await session.close();
		await clock.pass(500);
		expect(onServer()).toEqual({ a: 'mine' });
		expect(waitingFiles('account')).toEqual([]);
		expect((await listLocal(scope, 'document')).find((row) => row.id === session.id)?.waiting).toBeNull();
	});
	test('what was typed without a connection goes out when it is back, without opening the file', async () => {
		await shared('document');
		uninstall = installOutbox();
		browser.online = false;
		server.answers = -1;
		type('a');
		await clock.pass(1000);
		await session.close();
		await clock.pass(MINUTE);
		expect(waitingFiles('account')).toEqual([session.id]);
		expect((await listLocal(scope, 'document')).find((row) => row.id === session.id)?.waiting).toBe('unsent');
		let told = 0;
		const stop = onCommitted(() => { told++; });
		Object.assign(server, { answers: 0, asked: [] });
		browser.online = true;
		server.write('b', 'theirs');
		connected.set(true);
		await clock.pass(6000);
		stop();
		expect(onServer()).toEqual({ a: 'mine', b: 'theirs' });
		expect(waitingFiles('account')).toEqual([]);
		expect(told).toBeGreaterThan(0);
		// And it is all there when somebody opens it, sent once.
		session = await openArtifact(scope, session.id, 'document');
		expect(session.data.toJSON()).toEqual({ a: 'mine', b: 'theirs' });
		await clock.pass(5000);
		expect(server.piles()).toBe(1);
	});
	test('work from before this list was kept is found once', async () => {
		await shared('document');
		browser.online = false;
		server.answers = -1;
		type('a');
		await clock.pass(1000);
		await session.close();
		stored.clear();
		Object.assign(server, { answers: 0 });
		browser.online = true;
		uninstall = installOutbox();
		connected.set(true);
		await clock.pass(6000);
		expect(onServer()).toEqual({ a: 'mine' });
	});
	test('a closed file the server refuses is not offered again and again, and the next one still goes', async () => {
		await shared('document');
		type('a');
		server.refuses = 400;
		await session.close();
		await clock.pass(1000);
		expect(server.piles()).toBe(1);
		uninstall = installOutbox();
		for (let again = 0; again < 5; again++) { connected.set(true); await clock.pass(6000); connected.set(false); }
		expect(server.piles()).toBe(1);
		expect(waitingFiles('account')).toEqual([session.id]);
		// Nobody touches anything any more, and the connection stands.
		connected.set(true);
		await clock.pass(6000);
		server.refuses = 0;
		await clock.pass(16 * MINUTE);
		expect(onServer()).toEqual({ a: 'mine' });
		expect(waitingFiles('account')).toEqual([]);
	});
	for (const [status, code] of [[429, 'too_much_written'], [507, 'server_full']] as const) test(`${code}: a closed file waits too, and then goes out`, async () => {
		await shared('document');
		type('a');
		Object.assign(server, { refuses: status, code });
		await session.close();
		await clock.pass(1000);
		uninstall = installOutbox();
		connected.set(true);
		await clock.pass(6000);
		expect(server.piles()).toBe(1);
		server.refuses = 0;
		await clock.pass(16 * MINUTE);
		expect(onServer()).toEqual({ a: 'mine' });
		expect(waitingFiles('account')).toEqual([]);
	});
	test('a closed file in a frozen document goes out when the owner opens it again, while the connection stands', async () => {
		await shared('document');
		uninstall = installOutbox();
		connected.set(true);
		server.meta.role = 'editor';
		server.freeze();
		type('a');
		await session.close();
		await clock.pass(MINUTE);
		expect(waitingFiles('account')).toEqual([session.id]);
		server.asked.length = 0;
		await clock.pass(3 * 60 * MINUTE);
		expect(server.asked.length).toBeLessThan(12);
		server.resume();
		await clock.pass(31 * MINUTE);
		expect(onServer()).toEqual({ a: 'mine' });
	});
	test('one file the server stumbles over does not hold up the others', async () => {
		const files: Session[] = [];
		for (const key of ['first', 'second']) {
			await shared('document');
			browser.online = false; server.answers = -1;
			type(key);
			await session.close();
			files.push(session);
			browser.online = true; server.answers = 0;
		}
		const asked: string[] = [];
		globalThis.fetch = (async (url: string, init: { body: string }) => {
			const file = files.find(({ id }) => url.includes(id))!;
			asked.push(file === files[0] ? 'first' : 'second');
			server.answers = file === files[0] ? 500 : 0;
			return server.fetch(url, init);
		}) as unknown as typeof fetch;
		try {
			uninstall = installOutbox();
			connected.set(true);
			await clock.pass(6000);
			expect(asked).toEqual(['first', 'second']);
			expect(waitingFiles('account')).toEqual([files[0].id]);
		} finally { globalThis.fetch = server.fetch as unknown as typeof fetch; }
	});
	test('the list finds what an older page left behind', async () => {
		await shared('document');
		browser.online = false; server.answers = -1;
		type('a');
		await session.close();
		noteWaiting('account', session.id, false);
		browser.online = true; server.answers = 0;
		await listLocal(scope, 'document');
		await clock.pass(1000);
		expect(onServer()).toEqual({ a: 'mine' });
	});
	test('a file that could not be closed goes on', async () => {
		await shared('document');
		type('a');
		disk.full = true;
		expect(await session.close()).toBe(false);
		disk.full = false;
		type('b');
		await clock.pass(5000);
		expect(onServer()).toEqual({ a: 'mine', b: 'mine' });
		await session.close();
	});
	test('a closed file that is frozen waits, and an owner’s draft is never sent by itself', async () => {
		await shared('document');
		uninstall = installOutbox();
		server.meta.role = 'editor';
		server.freeze();
		type('a');
		await session.close();
		await clock.pass(1000);
		connected.set(true);
		await clock.pass(6000);
		expect(onServer()).toEqual({});
		expect(waitingFiles('account')).toEqual([session.id]);
		server.meta.role = 'owner';
		server.meta.revision++;
		connected.set(false); connected.set(true);
		await clock.pass(6000);
		expect(onServer()).toEqual({});
		expect(waitingFiles('account')).toEqual([]);
		expect((await listLocal(scope, 'document')).find((row) => row.id === session.id)?.waiting).toBe('unpublished');
	});
	test('nothing waits: nobody asks the server anything', async () => {
		await shared('document');
		await session.close();
		uninstall = installOutbox();
		connected.set(true);
		server.asked.length = 0;
		await clock.pass(20 * MINUTE);
		expect(server.asked).toEqual([]);
		noteWaiting('account', 'x', true); noteWaiting('account', 'x', true); noteWaiting('another', 'y', true);
		expect([waitingFiles('account'), waitingFiles('another')]).toEqual([['x'], ['y']]);
		noteWaiting('account', 'x', false);
		expect(waitingFiles('account')).toEqual([]);
	});
});
