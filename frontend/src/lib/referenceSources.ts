/**
 * What a `^` link can point at, in every room this person can open: wiki pages, forum threads,
 * gallery pictures and project files. Nothing is asked for before somebody types `^` or opens such
 * a link, and an answer is used for two minutes. The server decides what each person gets.
 */
import { get } from 'svelte/store';
import { authSessionGeneration, getAuthToken } from './authSession';
import { channels } from './channelStore';
import { groupMembership } from './groupAccess';
import { listedGalleryRef } from './galleryRef';
import { objectRefStore, registerObjectRef, slugify, unregisterObjectRef, type ObjectRefRecord } from './objectRefRegistry';
import { getServerUrl } from './serverUrl';
import { isCovered, isCoveredForAll } from './spoilers';

export type ReferenceSection = 'w' | 'f' | 'g' | 'c';
type ObjectSection = Exclude<ReferenceSection, 'c'>;
export interface CodeFile { channelId: string; project: string; path: string }

const ROOM_TYPE: Record<ReferenceSection, string> = { w: 'wiki', f: 'forum', g: 'gallery', c: 'lore' };
const RECORD_KIND = { w: 'wiki_page', f: 'forum_post', g: 'gallery_work' } as const;
const KEEP_MS = 120_000;
/** Rooms asked at the same time. */
const AT_ONCE = 4;

const asked = new Map<string, { at: number; done: Promise<void> }>();
const codeFiles = new Map<string, string[]>();
let scope = '';

const scopeNow = () => JSON.stringify([getServerUrl(), groupMembership.realm(), authSessionGeneration(getServerUrl())]);
function sameScope(): string {
	const now = scopeNow();
	if (now !== scope) {
		scope = now;
		asked.clear();
		codeFiles.clear();
	}
	return now;
}

const millis = (micros: number) => (micros > 1e14 ? Math.floor(micros / 1000) : micros);

/** One room's contents, or null when it could not be read. */
async function readRoom(section: ObjectSection, channelId: string): Promise<ObjectRefRecord[] | null> {
	if (section === 'w') {
		const wiki = (await import('./wikiStore')).createWikiWorkspace();
		try {
			await wiki.loadWiki(channelId);
			if (get(wiki.wikiErrorStore)) return null;
			return get(wiki.wikiPagesStore).filter((page) => !page.isDeleted).map((page) => ({
				kind: 'wiki_page', id: page.pageId, slug: page.slug || slugify(page.title), title: page.title, channelId, updatedAt: millis(page.updatedAtMicros)
			}));
		} finally { wiki.dispose(); }
	}
	if (section === 'f') {
		const forum = (await import('./forumStore')).createForumWorkspace();
		try {
			await forum.loadThreads(channelId);
			if (get(forum.forumErrorStore)) return null;
			return get(forum.forumThreadsStore).map((thread) => ({
				kind: 'forum_post', id: thread.post_id, slug: slugify(thread.title), title: thread.title, channelId, updatedAt: millis(thread.created_at_micros)
			}));
		} finally { forum.dispose(); }
	}
	const gallery = (await import('./galleryStore')).createGalleryWorkspace();
	try {
		await gallery.loadGallery(channelId);
		if (get(gallery.galleryErrorStore)) return null;
		const roomToo = get(channels).find((channel) => channel.id === channelId)?.forceSpoiler === true;
		return get(gallery.galleryItemsStore).map((item) => {
			const forOthers = get(isCoveredForAll)(item.spoiler, roomToo);
			return listedGalleryRef(item, channelId, forOthers || get(isCovered)(item.id, item.spoiler, roomToo), forOthers);
		});
	} finally { gallery.dispose(); }
}

async function loadRoom(section: ReferenceSection, channelId: string, started: string): Promise<boolean> {
	if (section === 'c') {
		const { listLoreFiles, parseLoreChannelId } = await import('./api/lore');
		const token = getAuthToken(), number = parseLoreChannelId(channelId);
		if (!token || number === null) return false;
		const files = await listLoreFiles(token, number);
		if (scopeNow() === started) codeFiles.set(channelId, files.filter((file) => file.status !== 'deleted').map((file) => file.path));
		return true;
	}
	const records = await readRoom(section, channelId);
	if (!records) return false;
	if (scopeNow() !== started) return true;
	const kept = new Set(records.map((record) => record.id));
	for (const old of get(objectRefStore).values()) {
		if (old.kind === RECORD_KIND[section] && old.channelId === channelId && !kept.has(old.id)) unregisterObjectRef(old.kind, old.id);
	}
	for (const record of records) registerObjectRef(record);
	return true;
}

/** Load these sections in every room of their kind. Resolves when all have answered; a room that fails is asked again next time. */
export async function loadReferences(sections: readonly ReferenceSection[], onProgress: () => void = () => {}): Promise<void> {
	const started = sameScope();
	const waiting: Promise<void>[] = [];
	const todo: Array<() => Promise<void>> = [];
	for (const section of sections) {
		for (const channel of get(channels)) {
			if (channel.type !== ROOM_TYPE[section]) continue;
			const key = `${section}:${channel.id}`, before = asked.get(key);
			if (before && Date.now() - before.at < KEEP_MS) { waiting.push(before.done); continue; }
			let finish = () => {};
			const entry = { at: Date.now(), done: new Promise<void>((resolve) => { finish = resolve; }) };
			asked.set(key, entry);
			waiting.push(entry.done);
			todo.push(async () => {
				const loaded = await loadRoom(section, channel.id, started).catch(() => false);
				if (!loaded && asked.get(key) === entry) asked.delete(key);
				finish();
				if (loaded && scopeNow() === started) onProgress();
			});
		}
	}
	const worker = async () => { for (let next = todo.shift(); next; next = todo.shift()) await next(); };
	await Promise.all([...Array.from({ length: Math.min(AT_ONCE, todo.length) }, worker), ...waiting]);
}

/** Loaded project files with `query` in their name or path: names that begin with it first, then short paths. */
export function searchCodeFiles(query: string, limit: number, wants: (path: string) => boolean = () => true): CodeFile[] {
	sameScope();
	const wanted = query.trim().toLowerCase();
	const found: Array<CodeFile & { rank: number }> = [];
	for (const channel of get(channels)) {
		if (channel.type !== 'lore') continue;
		for (const path of codeFiles.get(channel.id) ?? []) {
			if (!wants(path)) continue;
			const whole = path.toLowerCase(), name = whole.slice(whole.lastIndexOf('/') + 1);
			const rank = name.startsWith(wanted) ? 0 : name.includes(wanted) ? 1 : whole.includes(wanted) ? 2 : `${channel.name.toLowerCase()}/${whole}`.includes(wanted) ? 3 : -1;
			if (rank >= 0) found.push({ channelId: channel.id, project: channel.name, path, rank });
		}
	}
	return found.sort((a, b) => a.rank - b.rank || a.path.length - b.path.length || a.path.localeCompare(b.path)).slice(0, limit)
		.map(({ channelId, project, path }) => ({ channelId, project, path }));
}

/** The room of a linked item, looked up in the rooms of its kind when it is not known yet. */
export async function findReferenceRoom(kind: 'wiki_page' | 'forum_post' | 'gallery_work', id: string): Promise<string | undefined> {
	const known = () => [...get(objectRefStore).values()].find((record) => record.kind === kind && record.id === id)?.channelId || undefined;
	if (!known()) await loadReferences([kind === 'wiki_page' ? 'w' : kind === 'forum_post' ? 'f' : 'g']);
	return known();
}
