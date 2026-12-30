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
mock.module('$lib/authSession', () => ({ getAuthToken: () => 'token', onAuthSessionCleared: () => () => {} }));
mock.module('$lib/api/authRefresh', () => ({ tryRefresh: async () => false }));
const { createArtifact, from64, openArtifact, to64 } = await import('./session');
type Session = Awaited<ReturnType<typeof createArtifact>>;

const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, now: Date.now, fetch: globalThis.fetch };
const globals = ['window', 'document', 'navigator', 'indexedDB', 'BroadcastChannel'] as const;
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
	const tx = {
		error: null as unknown, oncomplete: () => {}, onabort: () => {},
		abort() { over = true; queueMicrotask(() => tx.onabort()); },
		objectStore: () => ({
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
/** A server with one file: it takes an update or refuses all of it, like the real one. */
const server = {
	doc: new Y.Doc(), meta: {} as Meta, refuses: 0, answers: 0, asked: [] as { at: number; update: boolean }[],
	piles: () => server.asked.filter((ask) => ask.update).length,
	/** Somebody else's change. */
	write(key: string, value: string) { server.doc.getMap('data').set(key, value); server.meta.revision++; },
	async fetch(url: string, init: { body: string }) {
		const { id, kind, vector, update } = JSON.parse(init.body);
		const answer = (status: number, value: unknown) => ({ ok: status < 400, status, headers: { get: () => null }, body: null, text: async () => JSON.stringify(value) });
		if (url.endsWith('/artifacts')) Object.assign(server.meta, { id, kind });
		else server.asked.push({ at: clock.now, update: !!update });
		if (server.answers === -1) throw new TypeError('Failed to fetch');
		if (server.answers) return answer(server.answers, { error: 'The words of the server' });
		if (update && server.refuses) return answer(server.refuses, { error: 'Workbook contains an unsupported field' });
		if (update) { Y.applyUpdate(server.doc, from64(update)); server.meta.revision++; server.meta.sequence++; }
		return answer(200, { meta: { ...server.meta }, reviews: [], accepted: !!update, delta: to64(Y.encodeStateAsUpdate(server.doc, vector ? from64(vector) : undefined)) });
	}
};
const browser = { online: true };

beforeAll(() => {
	const window = new EventTarget();
	const values: Record<(typeof globals)[number], unknown> = {
		window, document: { hidden: false }, navigator: { get onLine() { return browser.online; } }, BroadcastChannel: undefined,
		indexedDB: { open() { const request = { result: { transaction }, onsuccess: () => {} }; queueMicrotask(() => request.onsuccess()); return request; } }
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
	Object.assign(server, { doc: new Y.Doc(), refuses: 0, answers: 0, asked: [] });
	server.meta = { id: '', kind: 'sheets', format: 'native', title: 'Budget', mode: 'live', generation: 1, accessRevision: 1, sequence: 1, revision: 1, ownerUserId: 1, role: 'owner', grants: null, channelId: null, channelRole: 'viewer', updatedAt: 0, protectedRanges: [] };
	disk.full = false;
	browser.online = true;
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
		await clock.pass(20_000);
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
		globalThis.fetch = (async (url: string, init: { body: string }) => { if (++questions % 10 === 0) throw new TypeError('Failed to fetch'); return server.fetch(url, init); }) as unknown as typeof fetch;
		try { await clock.pass(30 * MINUTE); } finally { globalThis.fetch = server.fetch as unknown as typeof fetch; }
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
		Object.assign(server.meta, { mode: 'snapshot', generation: 2, revision: 9 });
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
	for (const [status, trouble] of [[404, 'gone'], [409, 'changed']] as const) test(`after a ${status} nobody asks any more, and the work stays`, async () => {
		await shared();
		type('a');
		server.answers = status;
		await clock.pass(3000);
		expect(state().trouble).toBe(trouble);
		server.asked.length = 0;
		await clock.pass(10 * MINUTE);
		expect(server.asked).toEqual([]);
		expect(waiting()).toBe(1);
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
