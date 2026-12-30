import { browser } from '$app/environment';
import type { QueuedAction } from '../types';

const QUEUE_STORE = 'outbound_queue';
const QUEUE_DB_NAME = 'wabi-queue';
const DB_VERSION = 1;
const MAX_QUEUE_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export class QueueDB {
	private db: IDBDatabase | null = null;
	private initPromise: Promise<void> | null = null;

	async init(): Promise<void> {
		if (!browser) return;
		if (this.db) return;
		if (this.initPromise) return this.initPromise;

		this.initPromise = new Promise((resolve, reject) => {
			const request = indexedDB.open(QUEUE_DB_NAME, DB_VERSION);

			request.onerror = () => reject(request.error);
			request.onsuccess = () => {
				this.db = request.result;
				resolve();
			};

			request.onupgradeneeded = (event) => {
				const db = (event.target as IDBOpenDBRequest).result;
				if (!db.objectStoreNames.contains(QUEUE_STORE)) {
					db.createObjectStore(QUEUE_STORE, { keyPath: 'key' });
				}
			};
		});

		return this.initPromise;
	}

	async put(key: string, value: unknown): Promise<void> {
		await this.init();
		if (!browser || !this.db) return;

		return new Promise<void>((resolve, reject) => {
			const tx = this.db!.transaction([QUEUE_STORE], 'readwrite');
			const store = tx.objectStore(QUEUE_STORE);
			const req = store.put(value);
			tx.oncomplete = () => resolve();
			tx.onabort = () => reject(tx.error || new Error('Queue transaction aborted'));
			req.onerror = () => reject(req.error);
		});
	}

	async get(key: string): Promise<unknown> {
		await this.init();
		if (!browser || !this.db) return null;

		return new Promise<unknown>((resolve, reject) => {
			const tx = this.db!.transaction([QUEUE_STORE], 'readonly');
			const store = tx.objectStore(QUEUE_STORE);
			const req = store.get(key);
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => reject(req.error);
		});
	}

	/** Atomic across tabs as well as callers. Resolve only after transaction
	 * commit; a request's onsuccess alone does not prove the claim persisted. */
	async updateAction(key: string, update: (current: QueuedAction) => QueuedAction | null): Promise<boolean> {
		await this.init();
		if (!browser || !this.db) return false;
		return new Promise((resolve, reject) => {
			const tx = this.db!.transaction([QUEUE_STORE], 'readwrite');
			const store = tx.objectStore(QUEUE_STORE);
			let changed = false;
			tx.oncomplete = () => resolve(changed);
			tx.onabort = () => reject(tx.error || new Error('Queue transaction aborted'));
			const request = store.get(key);
			request.onsuccess = () => {
				if (!request.result) return;
				const next = update(request.result);
				if (next) { store.put({ ...next, key }); changed = true; }
			};
		});
	}

	/** Takes a record out, if it is still as expected, in one step across tabs. */
	async takeAction(key: string, expected: (current: QueuedAction) => boolean): Promise<QueuedAction | null> {
		await this.init();
		if (!browser || !this.db) return null;
		return new Promise((resolve, reject) => {
			const tx = this.db!.transaction([QUEUE_STORE], 'readwrite');
			const store = tx.objectStore(QUEUE_STORE);
			let taken: QueuedAction | null = null;
			tx.oncomplete = () => resolve(taken);
			tx.onabort = () => reject(tx.error || new Error('Queue transaction aborted'));
			const request = store.get(key);
			request.onsuccess = () => {
				if (!request.result || !expected(request.result)) return;
				taken = request.result;
				store.delete(key);
			};
		});
	}

	async getAll(): Promise<unknown[]> {
		await this.init();
		if (!browser || !this.db) return [];

		return new Promise<unknown[]>((resolve, reject) => {
			const tx = this.db!.transaction([QUEUE_STORE], 'readonly');
			const store = tx.objectStore(QUEUE_STORE);
			const req = store.getAll();
			req.onsuccess = () => resolve(req.result as unknown[]);
			req.onerror = () => reject(req.error);
		});
	}

	async delete(key: string): Promise<void> {
		await this.init();
		if (!browser || !this.db) return;

		return new Promise<void>((resolve, reject) => {
			const tx = this.db!.transaction([QUEUE_STORE], 'readwrite');
			const store = tx.objectStore(QUEUE_STORE);
			const req = store.delete(key);
			req.onsuccess = () => resolve();
			req.onerror = () => reject(req.error);
		});
	}

	async clear(): Promise<void> {
		await this.init();
		if (!browser || !this.db) return;

		return new Promise<void>((resolve, reject) => {
			const tx = this.db!.transaction([QUEUE_STORE], 'readwrite');
			const store = tx.objectStore(QUEUE_STORE);
			const req = store.clear();
			req.onsuccess = () => resolve();
			req.onerror = () => reject(req.error);
		});
	}

	async prune(): Promise<number> {
		const all = await this.getAll();
		const now = Date.now();
		let pruned = 0;

		for (const item of all) {
			if (!this._isQueuedAction(item)) continue;
			const age = now - item.createdAt;
			if (age > MAX_QUEUE_AGE_MS) {
				const key = `${item.scopeId}:${item.id}`;
				await this.delete(key);
				pruned++;
			}
		}

		return pruned;
	}

	async trimToSize(maxSize: number): Promise<void> {
		const all = await this.getAll();
		if (all.length <= maxSize) return;
		const items = all.filter((item): item is QueuedAction => this._isQueuedAction(item));
		items.sort((a, b) => a.createdAt - b.createdAt);
		const toDelete = items.slice(0, items.length - maxSize);
		for (const item of toDelete) {
			await this.delete(`${item.scopeId}:${item.id}`);
		}
	}

	async getSize(): Promise<number> {
		const all = await this.getAll();
		return all.filter(item => this._isQueuedAction(item)).length;
	}

	private _isQueuedAction(item: unknown): item is QueuedAction {
		return (
			typeof item === 'object' &&
			item !== null &&
			'id' in item &&
			typeof (item as QueuedAction).id === 'string' &&
			'type' in item &&
			'scopeId' in item &&
			'status' in item
		);
	}
}
