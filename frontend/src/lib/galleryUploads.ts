/**
 * What somebody adds to a gallery goes on while they look at something else in Wabi. Every page of that
 * gallery shows how far it is, whichever one began it, and what did not get through waits there for
 * another try. All of it belongs to one sign-in on one server: signing out ends it, and so does a reload.
 */
import { get, writable } from 'svelte/store';
import type { MediaAlbum, MediaAlbumItem } from '$lib/api';
import { getAuthToken, onAuthSessionCleared, sameSignIn } from '$lib/authSession';
import { channels } from '$lib/channelStore';
import { createGalleryWorkspace, isGalleryFile } from '$lib/galleryStore';
import { groupMembership } from '$lib/groupAccess';
import { _ } from '$lib/i18n';
import { getServerUrl, normalizeServerUrl } from '$lib/serverUrl';
import { toast } from '$lib/toast';

export interface Wish { file: File; spoiler: boolean }

export interface RoomUploads {
	/** While it runs: how many of the files are in. `stopping`: somebody pressed Stop. */
	sending: { done: number; total: number; stopping?: boolean } | null;
	/** How the last ones went, for whoever is looking. */
	ended: { done: number; total: number } | null;
	/** What did not get through, for another try. */
	missed: Wish[];
	/** The server said no to this person here, so another try would end the same way. */
	refused: boolean;
	/** Files a gallery cannot show, by name. */
	skipped: string[];
}

interface Desk extends RoomUploads {
	room: string;
	name: string | undefined;
	waiting: Wish[];
	/** Counted in this go already. */
	counted: Set<File>;
	/** The room was on the list of rooms. When it is not any more, it was deleted or closed to this person. */
	listed: boolean;
	/** Sends without a page, and knows which files had arrived already. */
	workspace: ReturnType<typeof createGalleryWorkspace>;
}

const desks = new Map<string, Desk>();
const shown = writable<Readonly<Record<string, RoomUploads>>>({});
/** By room. A room without uploads is not in it. */
export const galleryUploads = { subscribe: shown.subscribe };

function tell(): void {
	shown.set(Object.fromEntries([...desks].map(([room, { sending, ended, missed, refused, skipped }]) => [room, { sending, ended, missed, refused, skipped }])));
}

let owner: { server: string; token: string } | null = null;
function sameHands(): boolean {
	const now = getAuthToken();
	return !!owner && !!now && owner.server === getServerUrl() && sameSignIn(owner.token, now);
}
/** What is here belonged to somebody else, or to another server: it goes. */
function settleIn(): void {
	if (sameHands()) return;
	for (const desk of [...desks.values()]) drop(desk);
	const token = getAuthToken();
	owner = token ? { server: getServerUrl(), token } : null;
}

function drop(desk: Desk): void {
	if (desks.get(desk.room) !== desk) return;
	desks.delete(desk.room);
	desk.workspace.dispose();
	tell();
	if (desk.sending) toast(get(_)('gallery.upload_cut_off', { values: { count: desk.sending.done, total: desk.sending.total } }), { tone: 'error' });
}

/** Nothing on its way and nothing to come back for: there is no more to say once nobody looks. Whoever `left` has read what was left out, and a no. */
function tidy(desk: Desk, left = false): void {
	if (desk.sending || pages.has(desk.room)) return;
	desk.ended = null;
	if (left) desk.skipped = [];
	if (desk.skipped.length === 0 && (desk.missed.length === 0 || (desk.refused && left))) drop(desk);
	else tell();
}

/** The pages of each gallery. Each says whether it can be seen: a folded panel is there and shows nothing. */
const pages = new Map<string, Set<() => boolean>>();
/** A page shows this gallery until it calls what it gets back. */
export function showUploadsOf(room: string, seen: () => boolean = () => true): () => void {
	settleIn();
	const page = () => seen();
	pages.set(room, (pages.get(room) ?? new Set()).add(page));
	return () => {
		const others = pages.get(room);
		if (!others?.delete(page)) return;
		if (others.size === 0) pages.delete(room);
		const desk = desks.get(room);
		if (desk) tidy(desk, true);
	};
}

type Added = (room: string, album: MediaAlbum, entry: MediaAlbumItem) => void;
const listeners = new Set<Added>();
/** Hear of every work the moment it is in. */
export function onWorkAdded(listener: Added): () => void {
	listeners.add(listener);
	return () => { listeners.delete(listener); };
}

/** Files for a gallery. While others are still on their way there, these come after them. */
export function addToGallery(room: string, name: string | undefined, wishes: Wish[]): void {
	settleIn();
	if (!room || wishes.length === 0) return;
	let desk = desks.get(room);
	if (!desk) {
		desk = { room, name, waiting: [], counted: new Set(), listed: false, sending: null, ended: null, missed: [], refused: false, skipped: [], workspace: createGalleryWorkspace() };
		desks.set(room, desk);
	}
	if (!desk.sending) {
		if (desk.refused) desk.missed = [];
		desk.skipped = [];
		desk.ended = null;
		desk.refused = false;
		desk.counted.clear();
	}
	desk.listed ||= get(channels).some((channel) => channel.id === room);
	const fits = wishes.filter(({ file }) => isGalleryFile(file));
	desk.skipped = [...desk.skipped, ...wishes.filter((wish) => !fits.includes(wish)).map(({ file }) => file.name)];
	desk.missed = desk.missed.filter(({ file }) => !fits.some((wish) => wish.file === file));
	desk.name = name;
	desk.waiting.push(...fits);
	// Another try of one that failed in this same go is not one more.
	const more = fits.filter(({ file }) => !desk.counted.has(file)).length;
	for (const { file } of fits) desk.counted.add(file);
	if (desk.sending) desk.sending = { ...desk.sending, total: desk.sending.total + more };
	else if (fits.length > 0) {
		desk.sending = { done: 0, total: fits.length };
		void send(desk);
	}
	tell();
}

async function send(desk: Desk): Promise<void> {
	const here = () => desks.get(desk.room) === desk;
	while (desk.waiting.length > 0) {
		// All that go together, so the album they belong in is asked for once.
		const { spoiler } = desk.waiting[0];
		const next = desk.waiting.findIndex((wish) => wish.spoiler !== spoiler);
		const files = desk.waiting.splice(0, next < 0 ? desk.waiting.length : next).map(({ file }) => file);
		const result = await desk.workspace.uploadGalleryImages(desk.room, files, desk.name, spoiler, (album, entry) => {
			if (!here()) return;
			desk.sending = { ...desk.sending!, done: desk.sending!.done + 1 };
			tell();
			for (const listener of listeners) listener(desk.room, album, entry);
		});
		if (!here()) return;
		if (!sameHands()) return drop(desk);
		if (result.errors.length > 0) console.error('[gallery] upload', result.errors);
		desk.missed = [...desk.missed, ...result.failed.map((file) => ({ file, spoiler }))];
		if (result.refused || desk.sending!.stopping) {
			desk.refused = result.refused === true;
			desk.missed = [...desk.missed, ...desk.waiting.splice(0)];
		}
		tell();
	}
	const done = desk.sending!.done, total = desk.sending!.total + desk.skipped.length;
	desk.sending = null;
	desk.counted.clear(); // or it keeps every file in memory
	desk.ended = { done, total };
	tell();
	if ([...(pages.get(desk.room) ?? [])].some((seen) => seen())) return;
	// Whoever is somewhere else hears how it went.
	toast(get(_)(done < total ? 'gallery.away_some' : done === 1 ? 'gallery.away_one' : 'gallery.away_all', { values: { count: done, total, gallery: desk.name ?? '' } }), {
		tone: done < total ? 'error' : 'info',
		timeout: 8000,
		action: get(_)('common.open'),
		onAction: () => { void import('$lib/navigateToRef').then(({ navigateToRef }) => navigateToRef({ kind: 'gallery', channelId: desk.room })); }
	});
	tidy(desk);
}

/** Stop. What is in stays in, and the rest waits like everything that did not get through. */
export function stopUploads(room: string): void {
	const desk = desks.get(room);
	if (!desk?.sending || desk.sending.stopping) return;
	desk.sending = { ...desk.sending, stopping: true };
	tell();
	desk.workspace.stopUploads();
}

/** Read and done with: what did not get through, or what a gallery cannot show. */
export function dismissUploads(room: string, what: 'missed' | 'skipped'): void {
	const desk = desks.get(room);
	if (!desk) return;
	desk[what] = [];
	tell();
}

channels.subscribe((list) => {
	// Empty while the app connects: that says nothing. With the only room gone, the server's no ends it.
	if (list.length === 0) return;
	for (const desk of [...desks.values()]) if (desk.listed && !list.some((channel) => channel.id === desk.room)) drop(desk);
});
const everything = () => { for (const desk of [...desks.values()]) drop(desk); };
onAuthSessionCleared((server) => { if (server === normalizeServerUrl(getServerUrl())) everything(); });
groupMembership.onContextChanged(everything);
groupMembership.onRevoked(({ channelId }) => { const desk = desks.get(channelId); if (desk) drop(desk); });
