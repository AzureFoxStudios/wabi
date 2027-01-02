import { browser } from '$app/environment';
import type { QueuedAction } from '../types';
import { mayBeThrownAway } from './groupPolicy';

const QUEUE_STORE = 'outbound_queue';
const QUEUE_DB_NAME = 'wabi-queue';
const DB_VERSION = 1;
const MAX_QUEUE_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** What the browser says when it has closed the database in the meantime. */
const CLOSED = ['InvalidStateError', 'AbortError', 'UnknownError'];

const isQueuedAction = (item: unknown): item is QueuedAction =>
	typeof item === 'object' &&
	item !== null &&
	'id' in item &&
	typeof (item as QueuedAction).id === 'string' &&
	'type' in item &&
	'scopeId' in item &&
	'status' in item;

export class QueueDB {
	private opening: Promise<IDBDatabase> | null = null;

	private open(): Promise<IDBDatabase> {
		if (this.opening) return this.opening;
		const opening = new Promise<IDBDatabase>((resolve, reject) => {
			const request = indexedDB.open(QUEUE_DB_NAME, DB_VERSION);
			request.onupgradeneeded = () => {
				if (!request.result.objectStoreNames.contains(QUEUE_STORE)) {
					request.result.createObjectStore(QUEUE_STORE, { keyPath: 'key' });
				}
			};
			request.onerror = () => reject(request.error);
			request.onsuccess = () => {
				const db = request.result;
				db.onclose = () => this.forget(opening);
				db.onversionchange = () => { db.close(); this.forget(opening); };
				resolve(db);
			};
		});
		opening.catch(() => this.forget(opening));
		return this.opening = opening;
	}
	private forget(opening: Promise<IDBDatabase>): void { if (this.opening === opening) this.opening = null; }

	/**
	 * One transaction. What it gives back counts only once all of it is on the disk: a request that succeeded proves
	 * nothing yet. A browser can close the database at any time, for example while the app is in the background.
	 * Nothing of that try is on the disk then, so it is opened anew and everything is done once more.
	 */
	private async run<T>(mode: IDBTransactionMode, nothing: T, work: (store: IDBObjectStore, give: (result: T) => void) => void): Promise<T> {
		if (!browser) return nothing;
		for (let first = true; ; first = false) {
			const opening = this.open();
			try {
				const db = await opening;
				return await new Promise<T>((resolve, reject) => {
					let result = nothing;
					const tx = db.transaction([QUEUE_STORE], mode);
					tx.oncomplete = () => resolve(result);
					tx.onabort = () => reject(tx.error || new Error('Queue transaction aborted'));
					work(tx.objectStore(QUEUE_STORE), (given) => { result = given; });
				});
			} catch (error) {
				if (!first || !CLOSED.includes((error as DOMException | null)?.name ?? '')) throw error;
				this.forget(opening);
			}
		}
	}

	put(_key: string, value: unknown): Promise<void> {
		return this.run<void>('readwrite', undefined, (store) => { store.put(value); });
	}

	get(key: string): Promise<unknown> {
		return this.run<unknown>('readonly', null, (store, give) => {
			const request = store.get(key);
			request.onsuccess = () => give(request.result);
		});
	}

	/** Atomic across tabs as well as callers. */
	updateAction(key: string, update: (current: QueuedAction) => QueuedAction | null): Promise<boolean> {
		return this.run('readwrite', false, (store, give) => {
			const request = store.get(key);
			request.onsuccess = () => {
				const next = request.result ? update(request.result) : null;
				if (next) { store.put({ ...next, key }); give(true); }
			};
		});
	}

	/** Takes a record out, if it is still as expected, in one step across tabs. */
	takeAction(key: string, expected: (current: QueuedAction) => boolean): Promise<QueuedAction | null> {
		return this.run<QueuedAction | null>('readwrite', null, (store, give) => {
			const request = store.get(key);
			request.onsuccess = () => {
				if (!request.result || !expected(request.result)) return;
				store.delete(key);
				give(request.result);
			};
		});
	}

	getAll(): Promise<unknown[]> {
		return this.run<unknown[]>('readonly', [], (store, give) => {
			const request = store.getAll();
			request.onsuccess = () => give(request.result);
		});
	}

	delete(key: string): Promise<void> {
		return this.run<void>('readwrite', undefined, (store) => { store.delete(key); });
	}

	clear(): Promise<void> {
		return this.run<void>('readwrite', undefined, (store) => { store.clear(); });
	}

	private async dispensable(): Promise<QueuedAction[]> {
		return (await this.getAll()).filter(isQueuedAction).filter(({ type }) => mayBeThrownAway(type));
	}

	async prune(): Promise<number> {
		const old = (await this.dispensable()).filter((item) => Date.now() - item.createdAt > MAX_QUEUE_AGE_MS);
		for (const item of old) await this.delete(`${item.scopeId}:${item.id}`);
		return old.length;
	}

	/** The oldest go first. It stays larger than that when it holds what nobody may throw away. */
	async trimToSize(maxSize: number): Promise<void> {
		const tooMany = await this.getSize() - maxSize;
		if (tooMany <= 0) return;
		const items = (await this.dispensable()).sort((a, b) => a.createdAt - b.createdAt);
		for (const item of items.slice(0, tooMany)) await this.delete(`${item.scopeId}:${item.id}`);
	}

	async getSize(): Promise<number> {
		return (await this.getAll()).filter(isQueuedAction).length;
	}
}
