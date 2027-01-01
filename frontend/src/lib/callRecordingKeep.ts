/**
 * Where a recording lives while it is made: on this device, piece by piece, so that a closed page or a
 * crash loses the last second and not the hour before it. IndexedDB, and in the desktop app also the
 * file in Documents/WabiRecordings. When the storage says no (full, or a private window), the pieces
 * stay in memory and the recording goes on.
 */
export const KEEP_DB = 'wabi-recordings';
const NOTES = 'recordings', PARTS = 'parts';
/** A recording nobody saved is offered this long. */
export const KEEP_UNSAVED_MS = 7 * 24 * 60 * 60 * 1000;
/** No piece for this long: the page that made it is gone. Only asked where the browser has no locks. */
const SILENT_MS = 30_000;
/** So much may wait for a storage that is full or too slow. Then the recording ends, before the page falls over. */
const MOST_IN_MEMORY = 500 * 1024 * 1024;

export interface KeptRecording {
	id: string;
	/** Server and account of the person who recorded. Nobody else on this device is offered it. */
	owner: string;
	fileName: string;
	mimeType: string;
	startedAt: number;
	lastAt: number;
	parts: number;
	/** Handed over as a file, or written into the folder by the desktop app. */
	saved: boolean;
	/** The desktop app wrote it here. */
	path?: string | null;
}

function open(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const opening = indexedDB.open(KEEP_DB, 1);
		opening.onupgradeneeded = () => {
			opening.result.createObjectStore(NOTES, { keyPath: 'id' });
			opening.result.createObjectStore(PARTS);
		};
		opening.onsuccess = () => resolve(opening.result);
		opening.onerror = () => reject(opening.error);
		opening.onblocked = () => reject(new Error('blocked'));
	});
}

async function change<T>(mode: IDBTransactionMode, work: (notes: IDBObjectStore, parts: IDBObjectStore) => IDBRequest<T>, db?: IDBDatabase): Promise<T> {
	const own = db ?? await open();
	try {
		return await new Promise<T>((resolve, reject) => {
			const job = own.transaction([NOTES, PARTS], mode);
			const asked = work(job.objectStore(NOTES), job.objectStore(PARTS));
			job.oncomplete = () => resolve(asked.result);
			job.onabort = () => reject(job.error ?? new Error('aborted'));
		});
	} finally {
		if (!db) own.close();
	}
}

const partKeys = (id: string) => IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);

/** The pieces of one recording, put together again. The browser reads them from the disk when it needs them. */
export async function keptBlob(note: Pick<KeptRecording, 'id' | 'mimeType'>): Promise<Blob> {
	const parts = await change<Blob[]>('readonly', (_notes, store) => store.getAll(partKeys(note.id)));
	return new Blob(parts, { type: note.mimeType });
}

export async function dropKept(id: string): Promise<void> {
	await change('readwrite', (notes, parts) => { parts.delete(partKeys(id)); return notes.delete(id); });
}

export async function markSaved(id: string, path: string | null = null): Promise<void> {
	await change('readwrite', (notes) => {
		const asked = notes.get(id);
		asked.onsuccess = () => { if (asked.result) notes.put({ ...asked.result, saved: true, path: path ?? asked.result.path }); };
		return asked;
	});
}

/**
 * What an earlier page left behind: recordings of this person that were cut off, the latest first. Throws
 * away what was saved, what is empty and what is too old. Recordings another tab is making are left alone.
 */
export async function leftRecordings(owner: string, now = Date.now()): Promise<KeptRecording[]> {
	if (typeof indexedDB === 'undefined') return [];
	const all = await change<KeptRecording[]>('readonly', (notes) => notes.getAll());
	const held = await heldElsewhere();
	const { offer, drop } = sortLeft(all, owner, now, held);
	for (const note of drop) await dropKept(note.id);
	return offer;
}

export function sortLeft(all: KeptRecording[], owner: string, now: number, held: Set<string> | null): { offer: KeptRecording[]; drop: KeptRecording[] } {
	const idle = all.filter((note) => (held ? !held.has(note.id) : now - note.lastAt > SILENT_MS));
	const drop = idle.filter((note) => note.saved || note.parts === 0 || now - note.lastAt > KEEP_UNSAVED_MS);
	return { offer: idle.filter((note) => note.owner === owner && !drop.includes(note)).sort((a, b) => b.startedAt - a.startedAt), drop };
}

const lockName = (id: string) => `wabi-recording-${id}`;

async function heldElsewhere(): Promise<Set<string> | null> {
	if (typeof navigator === 'undefined' || !navigator.locks?.query) return null;
	const { held = [] } = await navigator.locks.query();
	return new Set(held.map((lock) => lock.name ?? '').filter((name) => name.startsWith('wabi-recording-')).map((name) => name.slice(lockName('').length)));
}

/** A recording that is being made. */
export class RecordingKeeper {
	private db: IDBDatabase | null = null;
	/** Pieces the storage did not take, by their number. */
	private readonly memory = new Map<number, Blob>();
	private count = 0;
	private inMemory = 0;
	private work: Promise<unknown> = Promise.resolve();
	private release: () => void = () => {};

	private constructor(readonly note: KeptRecording) {}

	static async start(note: Omit<KeptRecording, 'lastAt' | 'parts' | 'saved'>): Promise<RecordingKeeper> {
		const keeper = new RecordingKeeper({ ...note, lastAt: note.startedAt, parts: 0, saved: false });
		try {
			keeper.db = await open();
			await change('readwrite', (notes) => notes.put(keeper.note), keeper.db);
			void navigator.locks?.request(lockName(note.id), () => new Promise<void>((done) => { keeper.release = done; })).catch(() => undefined);
		} catch (error) {
			console.warn('[CallRecording] this browser keeps nothing on the device, so the recording stays in memory:', error);
			keeper.db = null;
		}
		return keeper;
	}

	get full(): boolean { return this.inMemory > MOST_IN_MEMORY; }

	/** The browser wrote down another kind than it was asked for, or the desktop app gave the file its name. */
	correct(facts: Partial<Pick<KeptRecording, 'mimeType' | 'path' | 'fileName'>>): void {
		Object.assign(this.note, facts);
		this.work = this.work.then(async () => { if (this.db) await change('readwrite', (notes) => notes.put(this.note), this.db); }).catch(() => undefined);
	}

	add(piece: Blob): void {
		const n = this.count++;
		this.inMemory += piece.size;
		this.memory.set(n, piece);
		this.work = this.work.then(async () => {
			if (!this.db) return;
			Object.assign(this.note, { lastAt: Date.now(), parts: n + 1 });
			await change('readwrite', (notes, parts) => { parts.put(piece, [this.note.id, n]); return notes.put(this.note); }, this.db);
			this.memory.delete(n);
			this.inMemory -= piece.size;
		}).catch((error) => console.warn('[CallRecording] a piece stays in memory:', error));
	}

	async blob(): Promise<Blob> {
		await this.work;
		const stored = new Map<number, Blob>();
		if (this.db && this.memory.size < this.count) {
			const [keys, parts] = await Promise.all([
				change<IDBValidKey[]>('readonly', (_notes, store) => store.getAllKeys(partKeys(this.note.id)), this.db),
				change<Blob[]>('readonly', (_notes, store) => store.getAll(partKeys(this.note.id)), this.db)
			]);
			keys.forEach((key, i) => stored.set((key as [string, number])[1], parts[i]));
		}
		const pieces = Array.from({ length: this.count }, (_, n) => this.memory.get(n) ?? stored.get(n));
		if (pieces.some((piece) => !piece)) throw new Error('A piece of the recording is missing.');
		return new Blob(pieces as Blob[], { type: this.note.mimeType });
	}

	async saved(path: string | null = null): Promise<void> {
		if (this.db) await markSaved(this.note.id, path).catch(() => undefined);
	}

	/** The page lets go of it: what is not marked as saved is offered the next time. */
	close(): void {
		this.release();
		this.db?.close();
		this.db = null;
	}

	async drop(): Promise<void> {
		await this.work;
		this.close();
		this.memory.clear();
		await dropKept(this.note.id).catch(() => undefined);
	}
}
