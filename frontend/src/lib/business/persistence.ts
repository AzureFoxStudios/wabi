import type { BusinessDataSnapshot } from './types';

export interface PlannerRecord { scope: string; revision: number; data: BusinessDataSnapshot }
export interface PlannerDraft { scope: string; id: string; data: BusinessDataSnapshot; savedAt: number }
export interface PlannerPersistence {
	read(scope: string): Promise<PlannerRecord | null>;
	write(scope: string, revision: number, data: BusinessDataSnapshot, draftId: string): Promise<number>;
	drafts(scope: string): Promise<PlannerDraft[]>;
}
export class PlannerConflict extends Error {
	constructor() { super('Planner changed in another window. Your draft is kept; export it before loading the saved version.'); }
}
/** The desktop app's own store answers with the same words, as text (personal_planner.rs). */
export const isPlannerConflict = (error: unknown): boolean => error instanceof PlannerConflict || (typeof error === 'string' && error.startsWith('Planner changed in another window'));

const DB_NAME = 'wabi-planner';
function openDatabase(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(DB_NAME, 1);
		let abandoned = false;
		const fail = (error: unknown) => { abandoned = true; reject(error); };
		request.onupgradeneeded = () => {
			request.result.createObjectStore('notebooks', { keyPath: 'scope' });
			const drafts = request.result.createObjectStore('drafts', { keyPath: ['scope', 'id'] });
			drafts.createIndex('scope', 'scope');
		};
		request.onblocked = () => fail(new Error('Close older Wabi windows, then retry Planner storage.'));
		request.onerror = () => fail(request.error);
		request.onsuccess = () => {
			if (abandoned) { request.result.close(); return; }
			request.result.onversionchange = () => request.result.close();
			resolve(request.result);
		};
	});
}

export const browserPlannerPersistence: PlannerPersistence = {
	async read(scope) {
		const db = await openDatabase();
		try {
			return await new Promise<PlannerRecord | null>((resolve, reject) => {
				const tx = db.transaction('notebooks', 'readonly');
				const request = tx.objectStore('notebooks').get(scope);
				tx.oncomplete = () => resolve(request.result ?? null);
				tx.onabort = () => reject(tx.error ?? new Error('Planner read was interrupted.'));
			});
		} finally { db.close(); }
	},
	async write(scope, revision, data, draftId) {
		const db = await openDatabase();
		try {
			return await new Promise<number>((resolve, reject) => {
				const tx = db.transaction(['notebooks', 'drafts'], 'readwrite');
				const store = tx.objectStore('notebooks');
				const request = store.get(scope);
				let conflict = false;
				request.onsuccess = () => {
					const current = request.result as PlannerRecord | undefined;
					if ((current?.revision ?? 0) !== revision) {
						conflict = true;
						// Preserve the losing editor independently, in the same transaction.
						tx.objectStore('drafts').put({ scope, id: draftId, data, savedAt: Date.now() });
					} else {
						store.put({ scope, revision: revision + 1, data });
						tx.objectStore('drafts').delete([scope, draftId]);
					}
				};
				tx.oncomplete = () => conflict ? reject(new PlannerConflict()) : resolve(revision + 1);
				tx.onabort = () => reject(tx.error ?? new Error('Planner save was interrupted.'));
			});
		} finally { db.close(); }
	},
	async drafts(scope) {
		const db = await openDatabase();
		try {
			return await new Promise<PlannerDraft[]>((resolve, reject) => {
				const tx = db.transaction('drafts', 'readonly');
				const request = tx.objectStore('drafts').index('scope').getAll(scope);
				tx.oncomplete = () => resolve(request.result);
				tx.onabort = () => reject(tx.error ?? new Error('Planner recovery read was interrupted.'));
			});
		} finally { db.close(); }
	}
};

async function personalRequest<T>(request: Record<string, unknown>): Promise<T> {
	const { invoke } = await import('@tauri-apps/api/core');
	return invoke<T>('personal_planner_request', { request });
}
/** Personal desktop storage never falls back silently to a different database. */
export const plannerPersistence: PlannerPersistence = {
	read(scope) {
		return scope === 'planner:personal-desktop:v1'
			? personalRequest<PlannerRecord | null>({ scope, operation: 'read' })
			: browserPlannerPersistence.read(scope);
	},
	write(scope, revision, data, draftId) {
		return scope === 'planner:personal-desktop:v1'
			? personalRequest<number>({ scope, operation: 'write', revision, data, draftId })
			: browserPlannerPersistence.write(scope, revision, data, draftId);
	},
	drafts(scope) {
		return scope === 'planner:personal-desktop:v1'
			? personalRequest<PlannerDraft[]>({ scope, operation: 'drafts' })
			: browserPlannerPersistence.drafts(scope);
	}
};
