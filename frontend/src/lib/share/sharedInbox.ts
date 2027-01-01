/**
 * What another app shared into Wabi, until the person says what happens with it.
 *
 * The service worker (static/sw.js, `receiveShare`) or the Android app puts it here; it lives on
 * this device only, so a sign-in in between does not lose it. It comes from outside: it is shown
 * and nothing else. It never opens, runs, or goes to a room by itself, and it is deleted when the
 * person cancels, when a room's message box has taken it, on sign-out, and after a day.
 */
export interface SharedItem {
	id: string;
	at: number;
	title: string;
	text: string;
	url: string;
	files: File[];
	/** Names of files the phone could not hand over. */
	left?: string[];
}

/** The same names as in static/sw.js; sharedInbox.test.ts compares them. */
export const SHARED_DB = 'wabi-shared-in';
export const SHARED_STORE = 'items';
export const SHARE_PARAM = 'wabiShare';
export const KEEP_SHARED_MS = 24 * 60 * 60 * 1000;
export const MAX_SHARED_ITEMS = 5;
export const MAX_SHARED_FILES = 20;
/** The composer's own limit for one file. */
export const MAX_SHARED_FILE_BYTES = 1024 * 1024 * 1024;

function openInbox(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const opening = indexedDB.open(SHARED_DB, 1);
		opening.onupgradeneeded = () => opening.result.createObjectStore(SHARED_STORE, { keyPath: 'id' });
		opening.onsuccess = () => resolve(opening.result);
		opening.onerror = () => reject(opening.error);
	});
}

async function inInbox<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
	const db = await openInbox();
	try {
		return await new Promise<T>((resolve, reject) => {
			const change = db.transaction(SHARED_STORE, mode);
			const asked = work(change.objectStore(SHARED_STORE));
			change.oncomplete = () => resolve(asked.result);
			change.onabort = () => reject(change.error);
		});
	} finally {
		db.close();
	}
}

export const keepShared = (item: SharedItem): Promise<unknown> => inInbox('readwrite', (store) => store.put(item));
export const dropShared = (id: string): Promise<unknown> => inInbox('readwrite', (store) => store.delete(id));
/** At a sign-out: everything, except what an account of another server has seen. That waits for it. */
export const dropAllShared = (server: string): Promise<unknown> => inInbox('readwrite', (store) => {
	const owners = readOwners(localStorage);
	const all = store.getAllKeys();
	all.onsuccess = () => { for (const id of all.result) if (serverOf(owners[String(id)] ?? server) === server) store.delete(id); };
	return all;
});

/** What is waiting, oldest first, and how many were thrown away because they were too old or too many. */
export async function waitingShared(now = Date.now()): Promise<{ items: SharedItem[]; lost: number }> {
	const all = await inInbox<SharedItem[]>('readonly', (store) => store.getAll());
	const { keep, drop } = sortShared(all, now);
	for (const item of drop) await dropShared(item.id);
	return { items: keep, lost: drop.length };
}

export function sortShared(all: SharedItem[], now: number): { keep: SharedItem[]; drop: SharedItem[] } {
	const fresh = (item: SharedItem) => now - item.at < KEEP_SHARED_MS && item.at - now < KEEP_SHARED_MS;
	const keep = all.filter(fresh).sort((a, b) => a.at - b.at).slice(-MAX_SHARED_ITEMS);
	return { keep, drop: all.filter((item) => !keep.includes(item)) };
}

const OWNERS = 'wabi_shared_owners';

/** An owner is `<server> <account number>`. */
const serverOf = (owner: string): string => owner.split(' ')[0];

function readOwners(storage: Pick<Storage, 'getItem'>): Record<string, string> {
	try { return JSON.parse(storage.getItem(OWNERS) ?? '{}') ?? {}; } catch { return {}; }
}

/**
 * Whose a waiting share is: nobody's until it was shown, then the account's that saw it. Somebody
 * else who signs in on this device never gets it: on the same server it goes (`others`), and what an
 * account of another server has seen waits for that account (`waiting`). Kept beside the files, so
 * they are not written again.
 */
export function claimShared(items: SharedItem[], me: string, storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage): { mine: SharedItem[]; others: SharedItem[]; waiting: SharedItem[] } {
	const owners = readOwners(storage);
	const mine = items.filter(({ id }) => (owners[id] ?? me) === me);
	const known = [...Object.entries(owners), ...items.filter(({ id }) => !(id in owners)).map(({ id }) => [id, me])].slice(-50);
	try { storage.setItem(OWNERS, JSON.stringify(Object.fromEntries(known))); } catch { /* no storage: it stays nobody's */ }
	const notMine = items.filter((item) => !mine.includes(item));
	const here = ({ id }: SharedItem) => serverOf(owners[id]) === serverOf(me);
	return { mine, others: notMine.filter(here), waiting: notMine.filter((item) => !here(item)) };
}

/** Title, text and address in one text, each said once: many apps repeat the address inside the text. */
export function sharedText(item: Pick<SharedItem, 'title' | 'text' | 'url'>): string {
	const parts: string[] = [];
	for (const part of [item.text, item.url, item.title].map((value) => value.trim())) {
		if (part && !parts.some((said) => said.includes(part))) parts.push(part);
	}
	// The title goes first, but only the text decides whether it is a repetition.
	const title = item.title.trim();
	return (parts.length > 1 && parts.at(-1) === title ? [title, ...parts.slice(0, -1)] : parts).join('\n');
}

/** Words from outside are never a command: `/…` at the start of a message box is one. */
export function neverACommand(text: string): string {
	return /^\s*\//.test(text) ? `> ${text.trimStart()}` : text;
}

/** The files a message can carry, and the names of those it cannot. */
export function usableFiles(item: Pick<SharedItem, 'files' | 'left'>): { files: File[]; left: string[] } {
	const small = item.files.filter((file) => file.size <= MAX_SHARED_FILE_BYTES);
	const files = small.slice(0, MAX_SHARED_FILES);
	return { files, left: [...(item.left ?? []), ...item.files.filter((file) => !files.includes(file)).map((file) => file.name)] };
}

/**
 * How the last share ended, read from the address once: `kept`, or `lost` when the service worker
 * could not keep it or never saw it (`1` is the address in the manifest). Null: no share.
 */
export function takeShareResult(view: Pick<Window, 'location' | 'history'> = window): 'kept' | 'lost' | null {
	const url = new URL(view.location.href);
	const value = url.searchParams.get(SHARE_PARAM);
	if (value === null) return null;
	url.searchParams.delete(SHARE_PARAM);
	view.history.replaceState(view.history.state, '', url.pathname + url.search + url.hash);
	return /^[0-9a-f-]{36}$/.test(value) ? 'kept' : 'lost';
}
