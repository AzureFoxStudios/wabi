/**
 * What somebody is typing and has not sent, kept on this device so that a reload, an update or a
 * crash does not take it. Words only, one entry for each server, account and place.
 *
 * Who it is for decides where it lies:
 *  - Signed in with "stay signed in": in localStorage, like the sign-in itself.
 *  - Signed in for this visit only: in sessionStorage, so it goes when the tab does.
 *  - A guest: nowhere. Their account ends with the visit.
 * Signing out erases it. Nothing typed in a private chat or a group comes here at all: those can be
 * encrypted, and then the device must not hold what the server may not see.
 *
 * Two windows can write in the same place. Each writes an entry of its own, and the next editor there
 * takes the newest. What it took goes away once it is changed, sent or discarded here. When that was the
 * entry of an editor that is still open in the other window, that window writes its words again. So
 * neither takes anything from the other.
 */
import { writable } from 'svelte/store';
import { getStoredDbUserId, onAuthSessionCleared, signInIsRemembered } from './authSession';
import { groupContext } from './groupAccess';
import { currentUser } from './presenceIdentity';
import { normalizeServerUrl } from './serverUrl';
import { mainHidden } from './windowing/panelPages';

const PREFIX = 'wabi.draft.v1:';
const KEPT_FOR_MS = 30 * 24 * 60 * 60 * 1000;
/** More than any of the forms takes. A device has about five million for everything in Wabi. */
const LARGEST = 400_000;
const QUIET_MS = 400;
/** Stands for the server of something that belongs to this device and to no account. Nothing signs it out. */
export const ON_THIS_DEVICE = 'this-device';

interface Entry { at: number; tab: string; words: unknown }
interface Place { server: string; account: string; kind: string; channel: string; surface: string }
/** What an open editor of this window wrote or took over for one place. */
interface Held { words: string | null; took: { store: Storage; key: string; raw: string } | null; safe: boolean }

const writer = Math.random().toString(36).slice(2, 10);
const held = new Map<string, Held>();
const waiting = new Map<string, { place: Place; words: unknown }>();
/** The account this window uses on each server. */
const accounts = new Map<string, string>();
/** The last one did not fit. It shows a moment after the last key press. */
export const deviceFull = writable(false);
/** Goes up when another window wrote, sent or discarded something: what waits somewhere can be something else now. */
export const draftsElsewhere = writable(0);
let timer: ReturnType<typeof setTimeout> | null = null;

function stores(): Storage[] {
	const found: Storage[] = [];
	for (const name of ['localStorage', 'sessionStorage'] as const) {
		try { if (globalThis[name]) found.push(globalThis[name]); } catch { /* Closed by the browser. */ }
	}
	return found;
}
/** A reload comes back to its own words before those of another tab. */
function thisTab(): string {
	try {
		const known = sessionStorage.getItem('wabi.draft.tab');
		if (known) return known;
		sessionStorage.setItem('wabi.draft.tab', writer);
	} catch { /* Then this page load is the tab. */ }
	return writer;
}
const nameOf = (place: Place): string => JSON.stringify([place.server, place.account, place.kind, place.channel, place.surface]);
function placeOf(key: string): { place: Place; writer: string } | null {
	if (!key.startsWith(PREFIX)) return null;
	try {
		const [server, account, kind, channel, surface, by] = JSON.parse(key.slice(PREFIX.length)) as string[];
		return { place: { server, account, kind, channel, surface }, writer: by };
	} catch { return null; }
}
const keyOf = (place: Place): string => PREFIX + JSON.stringify([place.server, place.account, place.kind, place.channel, place.surface, writer]);

function each(visit: (store: Storage, key: string, place: Place) => void): void {
	for (const store of stores()) {
		const keys = Array.from({ length: store.length }, (_one, index) => store.key(index));
		for (const key of keys) {
			const found = key && placeOf(key);
			if (found) visit(store, key, found.place);
		}
	}
}
function entryAt(store: Storage, key: string): (Entry & { raw: string }) | null {
	try {
		const raw = store.getItem(key);
		const entry = raw ? JSON.parse(raw) as Entry : null;
		return entry && Number.isFinite(entry.at) ? { ...entry, raw: raw! } : null;
	} catch { return null; }
}

/** The entry somebody went on from goes, unless its window has written there since. */
function dropTaken(mine: Held): void {
	if (mine.took && mine.took.store.getItem(mine.took.key) === mine.took.raw) mine.took.store.removeItem(mine.took.key);
	mine.took = null;
}
/** Told a moment later: a page may be counting its drafts right now. */
let full = false;
function tellFull(now: boolean): void {
	if (now === full) return;
	full = now;
	queueMicrotask(() => deviceFull.set(full));
}
function write(place: Place, words: unknown): void {
	const name = nameOf(place), key = keyOf(place);
	const mine = held.get(name) ?? { words: null, took: null, safe: true };
	held.set(name, mine);
	const text = words == null ? null : JSON.stringify(words);
	if (text === mine.words && mine.safe) return;
	try {
		const target = text === null ? null : place.server === ON_THIS_DEVICE || signInIsRemembered(place.server) ? localStorage : sessionStorage;
		if (text !== null && text.length > LARGEST) throw new Error('too long to keep');
		target?.setItem(key, JSON.stringify({ at: Date.now(), tab: thisTab(), words } satisfies Entry));
		for (const store of stores()) if (store !== target) store.removeItem(key);
		dropTaken(mine);
		mine.safe = true;
		tellFull(false);
	} catch {
		// Full or closed. The page goes on holding it, and asks before it is left.
		mine.safe = text === null;
		tellFull(true);
	}
	mine.words = text;
}
/** Everything that still waits is written now. */
export function keepDraftsNow(): void {
	if (timer) { clearTimeout(timer); timer = null; }
	const due = [...waiting.values()];
	waiting.clear();
	for (const { place, words } of due) write(place, words);
}

/** Erases what one account left on a server: on sign-out, for this window's own account. */
export function eraseDrafts(server: string, account: string): void {
	const theirs = (place: Place) => place.server === server && place.account === account;
	for (const [name, { place }] of waiting) if (theirs(place)) waiting.delete(name);
	each((store, key, place) => {
		if (theirs(place)) store.removeItem(key);
	});
	// Another window can have removed the entries already. Then nothing here may write them again.
	for (const name of held.keys()) {
		const [at, whose] = JSON.parse(name) as string[];
		if (at === server && whose === account) held.delete(name);
	}
}
/** These drafts of one kind have gone to another window, which keeps them from now on. */
export function leaveDraftsToOtherWindow(kind: string, gone: { channel: string; surface: string }[]): void {
	keepDraftsNow();
	each((store, key, place) => {
		if (place.kind !== kind || placeOf(key)?.writer !== writer || !gone.some((one) => one.channel === place.channel && one.surface === place.surface)) return;
		store.removeItem(key);
		held.delete(nameOf(place));
	});
}
/** The entry of an open editor is gone: another window took it over, and changed, sent or discarded it. */
function writeAgain(place: Place, words: unknown): void {
	held.delete(nameOf(place));
	write(place, words);
}
function onOtherWindow({ key, newValue }: StorageEvent): void {
	const found = key && newValue === null ? placeOf(key) : null;
	const mine = found?.writer === writer ? held.get(nameOf(found.place)) : undefined;
	if (found && mine?.words && !mine.took) writeAgain(found.place, JSON.parse(mine.words));
	if (key?.startsWith(PREFIX)) draftsElsewhere.update((count) => count + 1);
}

/** Whose drafts these are. Null for a guest, whose account ends with the visit. */
function account(realm: string | null): { server: string; account: string } | null {
	if (!realm) return null;
	try {
		const [server, kind, id] = JSON.parse(realm) as string[];
		if (kind !== 'user' || !id) return null;
		accounts.set(server, id);
		return { server, account: id };
	} catch { return null; }
}
/** Private chats and groups, by the names the server gives them. */
const isPrivate = (channel: string): boolean => /^(dm[-_]|group-)/.test(channel);

/** The device's side of one kind of draft (composerDrafts.ts holds what the open editors show). */
export class DraftShelf<T> {
	/**
	 * `pack` gives the words worth keeping, or null when there are none. `unpack` makes a draft of them
	 * again. `whole` is false for a draft that has more than words, like a chosen picture.
	 */
	constructor(private kind: string, private pack: (draft: T) => unknown, private unpack: (words: never) => T, private whole: (draft: T) => boolean = () => true) {}

	private place(realm: string | null, channel: string, surface: string): Place | null {
		const whose = isPrivate(channel) ? null : account(realm);
		return whose && { ...whose, kind: this.kind, channel, surface };
	}
	private found(place: Place): { store: Storage; key: string; entry: Entry & { raw: string } }[] {
		keepDraftsNow();
		const name = nameOf(place), tab = thisTab();
		const all: { store: Storage; key: string; entry: Entry & { raw: string } }[] = [];
		each((store, key, other) => {
			const entry = nameOf(other) === name ? entryAt(store, key) : null;
			if (entry) all.push({ store, key, entry });
		});
		return all.sort((a, b) => Number(b.entry.tab === tab) - Number(a.entry.tab === tab) || b.entry.at - a.entry.at);
	}
	/** For an editor that opens: what it takes goes away once it is changed here. */
	read(realm: string | null, channel: string, surface: string): T | undefined {
		return this.look(realm, channel, surface, true);
	}
	/** Without taking it. */
	peek(realm: string | null, channel: string, surface: string): T | undefined {
		return this.look(realm, channel, surface, false);
	}
	private look(realm: string | null, channel: string, surface: string, take: boolean): T | undefined {
		const place = this.place(realm, channel, surface);
		if (!place) return undefined;
		for (const { store, key, entry } of this.found(place)) {
			try {
				const draft = this.unpack(entry.words as never);
				if (take) held.set(nameOf(place), { words: JSON.stringify(entry.words), took: key === keyOf(place) ? null : { store, key, raw: entry.raw }, safe: true });
				return draft;
			} catch { store.removeItem(key); }
		}
		return undefined;
	}
	/** Kept a moment after the last key press. Undefined: sent or discarded. */
	put(realm: string | null, channel: string, surface: string, draft: T | undefined): void {
		const place = this.place(realm, channel, surface);
		if (!place) return;
		waiting.set(nameOf(place), { place, words: draft === undefined ? null : this.pack(draft) });
		if (draft === undefined) return keepDraftsNow();
		timer ??= setTimeout(keepDraftsNow, QUIET_MS);
	}
	/** Words that came from another window, which is about to drop its own entry: they get one here at once, also when they are the same. */
	own(realm: string | null, channel: string, surface: string, draft: T): void {
		const place = this.place(realm, channel, surface);
		if (!place) return;
		waiting.delete(nameOf(place));
		const mine = held.get(nameOf(place));
		if (mine) mine.words = null;
		write(place, this.pack(draft));
	}
	/** Whether a room's drafts would survive a reload: not a guest's, and not while the device is full. */
	keeps(realm: string | null, channel: string): boolean {
		return this.place(realm, channel, '') !== null && !full;
	}
	/**
	 * The editor has closed. True when the device has all of it: then the page must not hold a copy, for
	 * another window may go on with it. What lies in this tab's own storage no other window can reach.
	 */
	rest(realm: string | null, channel: string, surface: string, draft: T): boolean {
		const place = this.place(realm, channel, surface);
		keepDraftsNow();
		if (!place || this.wouldLose(realm, channel, surface, draft)) return false;
		if (this.pack(draft) != null && !stores().some((store) => store === globalThis.localStorage && store.getItem(keyOf(place)) !== null)
			&& held.get(nameOf(place))?.took?.store !== globalThis.localStorage) return false;
		held.delete(nameOf(place));
		return true;
	}
	hasWords(draft: T): boolean { return this.pack(draft) != null; }
	/** The places in a room where something waits to be finished, the newest first. */
	places(realm: string | null, channel: string): string[] {
		const whose = this.place(realm, channel, '');
		if (!whose) return [];
		keepDraftsNow();
		const found: { surface: string; at: number }[] = [];
		each((store, key, place) => { if (nameOf({ ...place, surface: '' }) === nameOf(whose)) found.push({ surface: place.surface, at: entryAt(store, key)?.at ?? 0 }); });
		return [...new Set(found.sort((a, b) => b.at - a.at).map(({ surface }) => surface))];
	}
	remove(realm: string | null, channel: string): void {
		const whose = this.place(realm, channel, '');
		if (!whose) return;
		const here = (place: Place) => nameOf({ ...place, surface: '' }) === nameOf(whose);
		for (const [name, { place }] of waiting) if (here(place)) waiting.delete(name);
		each((store, key, place) => { if (here(place)) { store.removeItem(key); held.delete(nameOf(place)); } });
	}
	/** Leaving the page would lose something of this draft. */
	wouldLose(realm: string | null, channel: string, surface: string, draft: T): boolean {
		if (!this.whole(draft)) return true;
		if (this.pack(draft) == null) return false;
		const place = this.place(realm, channel, surface);
		if (!place) return true;
		keepDraftsNow();
		const mine = held.get(nameOf(place));
		if (!mine?.safe) return true;
		if (mine.took || stores().some((store) => store.getItem(keyOf(place)) !== null)) return false;
		writeAgain(place, this.pack(draft));
		return !held.get(nameOf(place))?.safe;
	}
}

/** Once, when the app starts: what nobody came back for, and who is here. */
function start(): void {
	const old = Date.now() - KEPT_FOR_MS;
	each((store, key) => { if ((entryAt(store, key)?.at ?? 0) < old) store.removeItem(key); });
	window.addEventListener('pagehide', keepDraftsNow);
	window.addEventListener('storage', onOtherWindow);
	document.addEventListener('visibilitychange', () => { if (mainHidden()) keepDraftsNow(); });
}
if (typeof window !== 'undefined' && typeof document !== 'undefined' && typeof window.addEventListener === 'function') start();

// Whose drafts a sign-out erases has to be known before the sign-in is gone, also when nothing was typed.
currentUser.subscribe(() => {
	const here = groupContext();
	if (here) accounts.set(here.server, here.account);
});
onAuthSessionCleared((cleared) => {
	const server = normalizeServerUrl(cleared) ?? cleared;
	const id = accounts.get(server) ?? getStoredDbUserId(server);
	accounts.delete(server);
	if (id) eraseDrafts(server, String(id));
});
