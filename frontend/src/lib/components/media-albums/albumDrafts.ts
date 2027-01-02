import { get, writable } from 'svelte/store';
import type { MediaAlbumScopeType } from '$lib/api';
import { getAuthToken, sameSignIn } from '$lib/authSession';
import { getServerUrl } from '$lib/serverUrl';

/**
 * What of the albums outlives their page: somebody closes the panel, looks at something else in Wabi, or has the
 * albums open twice, beside the chat and on the page. All of it belongs to one sign-in on one server, and nobody
 * else gets it. A reload lets go of it, as it does of every chosen file.
 */

/** What somebody chose and typed for the next file of an album. */
export interface Form { file: File | null; caption: string; spoiler: boolean }
/** Names typed for a new album, by room, and what waits in the forms, by album. */
export interface Words { newNames: Record<string, string>; forms: Record<number, Form> }

export interface Upload {
	/** `ours`: still the server and the account it was meant for. */
	room: { key: string; id: string; type: MediaAlbumScopeType; ours: () => boolean };
	albumId: number;
	album: string;
	file: File;
	caption: string;
	spoiler: boolean;
	refused?: boolean;
}
/** Every page of albums shows these two, whichever one began them. */
export const sending = writable<Upload[]>([]);
/** What did not get through, for another try. Each room tells its own. */
export const missed = writable<Upload[]>([]);

/** Words whose page was closed, the newest last. A page that is open keeps its own to itself. */
export const left = writable<Words[]>([]);

/** The forms of the pages that are open. A file is sent from one of them, and told of on all. */
export interface Desk { forms: () => Words['forms']; change: (forms: Words['forms']) => void }
export const desks = new Set<Desk>();

let owner: { server: string; token: string } | null = null;
function sameHands(): boolean {
	const now = getAuthToken();
	return !!owner && !!now && owner.server === getServerUrl() && sameSignIn(owner.token, now);
}

export function forgetAll(): void {
	left.set([]);
	sending.set([]);
	missed.set([]);
	const token = getAuthToken();
	owner = token ? { server: getServerUrl(), token } : null;
}
/** A page of albums opens. Answers false when what was here belonged to somebody else: that is gone now. */
export function settleIn(): boolean {
	if (sameHands()) return true;
	forgetAll();
	return false;
}

const blankName = (name: string | undefined) => !name?.trim();
const blankForm = (form: Form | undefined) => !form || (!form.file && !form.caption.trim() && !form.spoiler);
// Album ids are text once they are here, whatever their type says.
type ByKey<T> = Record<string, T>;
const only = <T>(of: ByKey<T>, wanted: (one: T) => boolean) => Object.fromEntries(Object.entries(of).filter(([, one]) => wanted(one)));

/** A page closes and its words wait for the next one. `late`: they come back after newer ones may have been left. */
export function leave({ newNames, forms }: Words, late = false): void {
	if (!sameHands()) return;
	const words: Words = { newNames: only(newNames, (name) => !blankName(name)), forms: only(forms as ByKey<Form>, (form) => !blankForm(form)) };
	if (isEmpty(words)) return;
	left.update((all) => (late ? [words, ...all] : [...all, words]));
}
const isEmpty = (words: Words) => !Object.keys(words.newNames).length && !Object.keys(words.forms).length;

/**
 * What waits goes where nothing stands yet, the newest first, and stops waiting. The page has it before anybody hears
 * of that: it listens itself, and would come for more while it looks empty.
 */
export function pickUp(mine: Words, take: (words: Words) => void): void {
	if (!sameHands()) return;
	const newNames: ByKey<string> = { ...mine.newNames }, forms: ByKey<Form> = { ...(mine.forms as ByKey<Form>) };
	let found = false;
	function split<T>(from: ByKey<T>, to: ByKey<T>, blank: (one: T | undefined) => boolean): ByKey<T> {
		const rest: ByKey<T> = {};
		for (const [key, one] of Object.entries(from)) {
			if (blank(to[key])) [to[key], found] = [one, true];
			else rest[key] = one;
		}
		return rest;
	}
	const rest = [...get(left)].reverse().map((words): Words => ({ newNames: split(words.newNames, newNames, blankName), forms: split(words.forms as ByKey<Form>, forms, blankForm) }));
	if (!found) return;
	take({ newNames, forms });
	left.set(rest.filter((words) => !isEmpty(words)).reverse());
}

/** What stands beside a file by now, on whichever page it was chosen. */
export function formWith(file: File): Form | undefined {
	return [...[...desks].map((desk) => desk.forms()), ...get(left).map((words) => words.forms)].flatMap((forms) => Object.values(forms)).find((form) => form.file === file);
}
/** What was typed for a file goes once it is in, but nothing that was typed for the next one meanwhile. */
export const afterwards = (form: Form, { caption, spoiler }: Pick<Form, 'caption' | 'spoiler'>): Form =>
	form.caption.trim() === caption && form.spoiler === spoiler ? { file: null, caption: '', spoiler: false } : { ...form, file: null };
/** It is in: no page and nothing that waits offers it a second time. */
export function fileIsIn(own: Upload): void {
	const without = (forms: Words['forms']): Words['forms'] => Object.fromEntries(Object.entries(forms).map(([key, form]) => [key, form.file === own.file ? afterwards(form, own) : form]));
	const holds = (forms: Words['forms']) => Object.values(forms).some((form) => form.file === own.file);
	for (const desk of desks) if (holds(desk.forms())) desk.change(without(desk.forms()));
	if (get(left).some((words) => holds(words.forms))) {
		left.update((all) => all.map((words) => ({ ...words, forms: only(without(words.forms) as ByKey<Form>, (form) => !blankForm(form)) })).filter((words) => !isEmpty(words)));
	}
}
