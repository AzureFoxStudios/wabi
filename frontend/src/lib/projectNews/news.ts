/**
 * New forum posts, wiki pages and gallery pictures of a project, for its Discussion. The server says
 * only "the forum of this project changed" (roomChanges.ts); what is new is then read through one
 * access-checked summary. Nothing here writes, and nothing is stored.
 */
import { readable, type Readable } from 'svelte/store';
import { fetchChannel } from '../api/channelAccess';
import { getStoredDbUserId, onAuthSessionCleared } from '../authSession';
import type { CardPerson } from '../projectCards';
import { watchRoom } from '../roomChanges';
import { getServerUrl } from '../serverUrl';
import { prepareMoves } from './play';

export interface NewsPost {
	threadId: string;
	title: string;
	lines: string[];
	authorUserId: number;
	createdAtMicros: number;
	editedAtMicros: number | null;
	votesUp: number;
	votesDown: number;
	replies: number;
	/** Whoever answered last comes first; three at most. */
	repliers: number[];
	lastReplyAtMicros: number | null;
	solved: boolean;
}
export interface NewsPage {
	pageId: string;
	title: string;
	/** From the first line that changed. */
	lines: string[];
	authorUserId: number;
	createdAtMicros: number;
	editedAtMicros: number | null;
	editors: number[] | null;
	/** Saves that belong together, up to the last one. */
	edits: number;
}
export interface NewsPicture {
	id: string;
	url: string;
	mime: string | null;
	name: string;
	caption: string | null;
	spoiler: boolean;
	byUserId: number | null;
	createdAtMicros: number;
	comments: number;
	/** Where the newest comments point, in percent of the picture. */
	pins: [number, number][];
}
export interface NewsLists { posts: NewsPost[]; pages: NewsPage[]; pictures: NewsPicture[] }

export type NewsKind = 'forum' | 'wiki' | 'gallery';
export type Happening = 'new' | 'reply' | 'edit' | 'solved' | 'up' | 'down' | 'comment';
/** Something that happened while this was on screen, and how it was before. */
export interface Change<T = NewsPost | NewsPage | NewsPicture> { token: string; what: Happening[]; before: T | null }

export interface ProjectNews extends NewsLists {
	people: CardPerson[];
	/** By `postKey`, `pageKey` and the id of a picture. */
	changes: ReadonlyMap<string, Change>;
	/** What came in last, for the announcement. */
	arrived: { kind: NewsKind; n: number } | null;
}

export const postKey = (post: Pick<NewsPost, 'threadId'>) => `post:${post.threadId}`;
export const pageKey = (page: Pick<NewsPage, 'pageId'>) => `page:${page.pageId}`;

const NONE: ReadonlyMap<string, Change> = new Map();
export const NO_NEWS: ProjectNews = { posts: [], pages: [], pictures: [], people: [], changes: NONE, arrived: null };

/** Older than this when it is first read: it happened while nobody here was looking. */
export const FRESH_MICROS = 15_000_000;
/** Votes and solutions carry no time. They play only if the look before was this recent. */
export const WATCHED_MS = 75_000;
/** Long enough for a row to pick up what happened; it then plays at its own pace. */
export const DUE_MS = 4000;
/** While much is going on, one read takes in everything of this long. */
const SPACED_MS = 700;
/** After this many reads within ten seconds a lot is going on: from there each read waits longer and brings more. */
const BUSY_READS = 5;
const BUSY_SPACED_MS = 2000;
/** The server had too many questions at once: everybody comes back, but not all together. */
const LATER_MS = 4000;

type Found = Map<string, Omit<Change, 'token'>>;

/** What happened between two reads. `watched`: the first of the two was a moment ago. */
export function newsChanges(before: Partial<NewsLists>, after: Partial<NewsLists>, nowMicros: number, watched: boolean): Found {
	const found: Found = new Map();
	const fresh = (at: number | null | undefined) => at != null && at >= nowMicros - FRESH_MICROS;
	const later = (at: number | null, was: number | null | undefined) => fresh(at) && at! > (was ?? 0);
	function compare<T extends NewsPost | NewsPage | NewsPicture>(old: T[] | undefined, now: T[] | undefined, key: (one: T) => string, what: (one: T, was: T | undefined) => (Happening | false | '')[]) {
		// The first read is the starting point, so nothing in it is new.
		if (!old || !now) return;
		const known = new Map(old.map((one) => [key(one), one]));
		for (const one of now) {
			const was = known.get(key(one));
			// Not known, but not made just now either: it lay further back than the server tells.
			const list = !was && fresh(one.createdAtMicros) ? ['new' as const] : what(one, was).filter((happening): happening is Happening => !!happening);
			if (list.length) found.set(key(one), { what: list, before: was ?? null });
		}
	}
	compare<NewsPost>(before.posts, after.posts, postKey, (post, was) => [
		later(post.lastReplyAtMicros, was?.lastReplyAtMicros) && 'reply',
		later(post.editedAtMicros, was?.editedAtMicros) && 'edit',
		watched && !!was && post.solved && !was.solved && 'solved',
		watched && !!was && post.votesUp > was.votesUp && 'up',
		watched && !!was && post.votesDown > was.votesDown && 'down'
	]);
	compare<NewsPage>(before.pages, after.pages, pageKey, (page, was) => [later(page.editedAtMicros, was?.editedAtMicros) && 'edit']);
	compare<NewsPicture>(before.pictures, after.pictures, (picture) => picture.id, (picture, was) => [watched && !!was && picture.comments > was.comments && 'comment']);
	return found;
}

const LIST: Record<NewsKind, keyof NewsLists> = { forum: 'posts', wiki: 'pages', gallery: 'pictures' };
const KINDS = Object.keys(LIST) as NewsKind[];
/** Every Discussion on screen plays what it hears itself, also when two show one project. */
let turn = 0;

/** What is new in a project whose Discussion is on screen, kept up to date while anyone listens. */
export function followProjectNews(channelId: string): Readable<ProjectNews> {
	return readable<ProjectNews>(NO_NEWS, (set) => {
		let server = getServerUrl();
		let account = getStoredDbUserId(server);
		let state = NO_NEWS;
		let known: Partial<NewsLists> = {};
		let people = new Map<number, CardPerson>();
		const lookedAt = new Map<NewsKind, number>();
		let stopped = false;
		/** A server from before this summary. */
		let absent = false;
		let epoch = 0;
		const timers = new Set<ReturnType<typeof setTimeout>>();

		const show = (next: Partial<ProjectNews>) => { state = { ...state, ...next }; set(state); };
		function forget() {
			epoch++;
			known = {};
			people = new Map();
			lookedAt.clear();
			for (const timer of timers) clearTimeout(timer);
			timers.clear();
			show(NO_NEWS);
		}
		/** A sign-out, another account or another server: what was read belongs to nobody here. */
		const sameSession = () => server === getServerUrl() && account === getStoredDbUserId(server);

		async function read(kinds: NewsKind[]): Promise<void> {
			if (!sameSession()) {
				server = getServerUrl();
				account = getStoredDbUserId(server);
				absent = false;
				forget();
			}
			if (account == null || absent) return;
			const mine = epoch;
			const response = await fetchChannel(channelId, `${server}/api/projects/${encodeURIComponent(channelId)}/news?kinds=${kinds.join(',')}`);
			if (stopped || mine !== epoch || !sameSession()) return;
			if (response.status === 404) absent = true;
			if ([401, 403, 404].includes(response.status)) return forget();
			if (!response.ok) { if (response.status === 429) later(kinds); return; }
			const body = await response.json();
			if (stopped || mine !== epoch || !sameSession()) return;
			take(kinds, body);
		}

		function take(kinds: NewsKind[], body: Record<string, unknown>) {
			const now = performance.now();
			const lists: Partial<NewsLists> = {};
			const found: Found = new Map();
			let arrived = state.arrived;
			for (const kind of kinds) {
				const name = LIST[kind];
				if (!Array.isArray(body[name])) continue;
				const list = { [name]: body[name] } as Partial<NewsLists>;
				const changes = newsChanges(known, list, Number(body.nowMicros), now - (lookedAt.get(kind) ?? -Infinity) <= WATCHED_MS);
				const n = [...changes.values()].filter((change) => change.what.includes('new')).length;
				if (n) arrived = { kind, n };
				for (const [key, change] of changes) found.set(key, change);
				Object.assign(lists, list);
				lookedAt.set(kind, now);
			}
			known = { ...known, ...lists };
			for (const person of Array.isArray(body.people) ? body.people as CardPerson[] : []) people.set(person.id, person);
			const token = String(++turn);
			const changes = new Map(state.changes);
			for (const [key, change] of found) changes.set(key, { ...change, token: `${key}:${token}` });
			if (found.size) {
				const timer = setTimeout(() => {
					timers.delete(timer);
					const left = [...state.changes].filter(([key, change]) => change.token !== `${key}:${token}`);
					show({ changes: new Map(left), ...(left.length ? {} : { arrived: null }) });
				}, DUE_MS);
				timers.add(timer);
			}
			show({ ...lists, people: [...people.values()], changes, arrived });
		}

		const wanted = new Set<NewsKind>();
		let joint: Promise<void> | null = null;
		let reads: number[] = [];
		const rest = () => {
			const now = performance.now();
			reads = reads.filter((at) => at > now - 10_000);
			return Math.max(30, (reads.at(-1) ?? -Infinity) + (reads.length >= BUSY_READS ? BUSY_SPACED_MS : SPACED_MS) - now);
		};
		function later(kinds: NewsKind[]) {
			const timer = setTimeout(() => {
				timers.delete(timer);
				for (const kind of kinds) look(kind).catch(() => { /* The watcher looks again. */ });
			}, LATER_MS * (1 + Math.random()));
			timers.add(timer);
		}
		/** The three pages often change together, or one of them again and again: one read for all of it. */
		function look(kind: NewsKind): Promise<void> {
			wanted.add(kind);
			return joint ??= new Promise((resolve) => setTimeout(resolve, rest())).then(() => {
				joint = null;
				const kinds = KINDS.filter((one) => wanted.delete(one));
				reads.push(performance.now());
				return stopped ? undefined : read(kinds);
			});
		}

		const watches = KINDS.map((kind) => watchRoom({ kind, channelId: () => channelId, busy: () => false, look: () => look(kind) }));
		const stopAuth = onAuthSessionCleared((origin) => { if (origin === server) forget(); });
		void prepareMoves();
		for (const kind of KINDS) look(kind).catch(() => { /* The watcher looks again. */ });
		return () => {
			stopped = true;
			for (const timer of timers) clearTimeout(timer);
			for (const watch of watches) watch.stop();
			stopAuth();
		};
	});
}
