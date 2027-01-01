/** What waits on this device, in the browser's own database. A browser can close that at any time. */
import { beforeEach, expect, mock, test } from 'bun:test';

mock.module('$app/environment', () => ({ browser: true, dev: false, building: false, version: 'test' }));
mock.module('$lib/groupAccess', () => ({ groupMembership: { realm: () => null, tracks: () => false, revision: () => null } }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => 'https://one.example' }));

/** As much of IndexedDB as the queue needs. What is stored outlives the connection to it. */
const stored = new Map<string, any>();
const disk = { opened: 0, refuses: 0, closed: [] as (() => void)[] };
const named = (name: string) => Object.assign(new Error(name), { name });
const later = (then: () => void) => queueMicrotask(then);
function transaction(mode: string) {
	const tx: any = { error: null };
	const changes: (() => void)[] = [];
	let open = 0;
	const request = (result: unknown) => {
		const asked: any = { result };
		open++;
		later(() => { asked.onsuccess?.(); open--; if (!open) { for (const change of changes) change(); tx.oncomplete?.(); } });
		return asked;
	};
	const write = (change: () => void) => { if (mode !== 'readwrite') throw named('ReadOnlyError'); changes.push(change); return request(undefined); };
	tx.objectStore = () => ({
		get: (key: string) => request(structuredClone(stored.get(key))),
		getAll: () => request([...stored.values()].map((value) => structuredClone(value))),
		put: (value: any) => write(() => stored.set(value.key, structuredClone(value))),
		delete: (key: string) => write(() => stored.delete(key)),
		clear: () => write(() => stored.clear())
	});
	return tx;
}
(globalThis as any).indexedDB = { open() {
	const asked: any = {};
	let shut = false;
	disk.opened++;
	later(() => {
		if (disk.refuses > 0) { disk.refuses--; asked.error = named('UnknownError'); asked.onerror(); return; }
		asked.result = {
			objectStoreNames: { contains: () => true }, close: () => { shut = true; },
			transaction: (_stores: string[], mode: string) => { if (shut) throw named('InvalidStateError'); return transaction(mode); }
		};
		disk.closed.push(() => { shut = true; });
		asked.onsuccess();
	});
	return asked;
} };

const { QueueDB } = await import('./db');
const { QueueManager } = await import('./manager');
const DAY = 24 * 60 * 60 * 1000;
const entry = (id: string, more: object = {}) => ({ id, key: `corechat:${id}`, scopeId: 'corechat', type: 'add-reaction', status: 'pending', createdAt: 1, payload: {}, ...more });
const ids = () => [...stored.values()].map(({ id }) => id);
beforeEach(() => { stored.clear(); Object.assign(disk, { opened: 0, refuses: 0, closed: [] }); });

test('the browser closed the database meanwhile: it is opened again, and nothing of what was asked is lost', async () => {
	const queue = new QueueDB();
	await queue.put('corechat:a', entry('a'));
	disk.closed.at(-1)!();
	await queue.put('corechat:b', entry('b'));
	expect(ids()).toEqual(['a', 'b']);
	disk.closed.at(-1)!();
	expect(await queue.updateAction('corechat:a', (now) => ({ ...now, status: 'failed' }))).toBe(true);
	disk.closed.at(-1)!();
	expect((await queue.takeAction('corechat:a', () => true))?.status).toBe('failed');
	expect(await queue.getSize()).toBe(1);
	expect(disk.opened).toBe(4);
});

test('it did not open: the next thing that is asked opens it', async () => {
	const queue = new QueueDB();
	disk.refuses = 2;
	await expect(queue.getAll()).rejects.toThrow('UnknownError');
	expect(await queue.getAll()).toEqual([]);
	await queue.put('corechat:a', entry('a'));
	expect(ids()).toEqual(['a']);
});

test('what was asked comes back once, and only when all of it is written', async () => {
	const queue = new QueueDB();
	await queue.put('corechat:a', entry('a'));
	expect(await queue.updateAction('corechat:a', () => null)).toBe(false);
	expect(await queue.updateAction('corechat:none', (now) => now)).toBe(false);
	expect(await queue.takeAction('corechat:a', ({ status }) => status === 'failed')).toBeNull();
	expect(await queue.get('corechat:a')).toMatchObject({ id: 'a' });
	await queue.delete('corechat:a');
	expect(ids()).toEqual([]);
});

test('too much on this device: what somebody wrote or took away stays, whoever it was, and there is no room for more', async () => {
	const words = { type: 'send-message', status: 'failed', authority: { realm: '["https://other.example","9"]' }, payload: { channelId: 'hall', clientMessageId: 'w', text: 'my only copy' } };
	const mine = [entry('w', words), entry('e', { type: 'edit-message' }), entry('d', { type: 'delete-message' }), entry('c', { type: 'delete-dm' })];
	const queue = new QueueDB();
	for (const kept of [...mine, entry('old'), entry('new', { createdAt: Date.now() })]) stored.set(kept.key, kept);
	expect(await queue.prune()).toBe(1);
	expect(ids()).toEqual(['w', 'e', 'd', 'c', 'new']);
	await queue.trimToSize(4);
	expect(ids()).toEqual(['w', 'e', 'd', 'c']);
	await queue.trimToSize(1);
	expect(ids()).toEqual(['w', 'e', 'd', 'c']);

	// The limit of the queue itself: the oldest of the rest makes room, and without any of the rest nothing is taken.
	for (let n = 0; n < 9_995; n++) stored.set(`corechat:m${n}`, entry(`m${n}`, words));
	stored.set('corechat:r', entry('r', { createdAt: Date.now() - DAY }));
	const manager = new QueueManager();
	await manager.enqueue({ scopeId: 'corechat', type: 'add-reaction', payload: {} });
	expect([stored.size, stored.has('corechat:r')]).toEqual([10_000, false]);
	stored.delete([...stored.keys()].at(-1)!);
	stored.set('corechat:last', entry('last', words));
	await expect(manager.enqueue({ scopeId: 'corechat', type: 'add-reaction', payload: {} })).rejects.toThrow();
	expect(stored.size).toBe(10_000);
	expect(ids().slice(0, 4)).toEqual(['w', 'e', 'd', 'c']);
});
