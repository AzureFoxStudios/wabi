import { writable, get } from 'svelte/store';
import { getAuthToken, onAuthSessionCleared } from '$lib/authSession';
import { fetchChannel } from './api/channelAccess';
import { getServerUrl } from '$lib/serverUrl';
import { groupMembership } from './groupAccess';
import { limitRefusalText } from './limitRefusal';
import { serverMembers, users, type User } from '$lib/socket';

export interface WikiPage {
	pageId: string;
	channelId: string;
	title: string;
	body: string;
	authorUserId: number;
	createdAtMicros: number;
	updatedAtMicros: number;
	isDeleted: boolean;
	parentPageId: string;
	slug: string;
	orderIndex: number;
}

export interface WikiRevision {
	revisionId: string;
	pageId: string;
	channelId: string;
	editorUserId: number;
	title: string;
	body: string;
	summary: string;
	createdAtMicros: number;
}

// Each mounted Wiki owns its page selection, revisions and request lifetime.
/** Why the server did not take a page: the status, and its reason in words when it gave one. */
export type WikiRefusal = { status: number; reason: string };
async function refusalOf(res: Response): Promise<WikiRefusal> {
	const answer = await res.json().catch(() => null) as { error?: unknown } | null;
	return { status: res.status, reason: limitRefusalText(answer) ?? (typeof answer?.error === 'string' ? answer.error : '') };
}

export function createWikiWorkspace() {
	const wikiPages = writable<WikiPage[]>([]);
	const wikiRevisions = writable<WikiRevision[]>([]);
	const historyStatus = writable<'idle' | 'loading' | 'ready' | 'failed'>('idle');
	const wikiLoading = writable(false);
	const wikiError = writable<string | null>(null);
	const wikiChannelId = writable<string | null>(null);
	let loadRequestId = 0;
	let revisionRequestId = 0;
	/** The page whose versions are in `wikiRevisions`. */
	let revisionsOf: string | null = null;
	let loadFailed = false;

	const wikiPagesStore = wikiPages;
	const wikiRevisionsStore = wikiRevisions;
	const wikiLoadingStore = wikiLoading;
	const wikiErrorStore = wikiError;

	let generation = 0;
	let disposed = false;
	function clear() {
	 generation += 1; loadRequestId += 1; revisionRequestId += 1; revisionsOf = null;
	 wikiPages.set([]); wikiRevisions.set([]); wikiChannelId.set(null);
	 wikiLoading.set(false); wikiError.set(null); historyStatus.set('idle');
	}
	function capture(channelId: string) {
	 const version = generation, token = getAuthToken(), server = getServerUrl();
	 return () => !disposed && generation === version && get(wikiChannelId) === channelId
	  && getAuthToken() === token && getServerUrl() === server;
	}
	const stopAuth = onAuthSessionCleared((server) => { if (server === getServerUrl()) clear(); });
	const stopContext = groupMembership.onContextChanged(clear);
	const stopRevocation = groupMembership.onRevoked(event => {
	 if (event.channelId === get(wikiChannelId)) clear();
	});
	function dispose() { disposed = true; clear(); stopAuth(); stopContext(); stopRevocation(); }

	function apiBase(): string {
		return `${getServerUrl()}/api/wiki`;
	}

	function headers(): Record<string, string> {
		const token = getAuthToken();
		return {
			'Content-Type': 'application/json',
			...(token ? { Authorization: `Bearer ${token}` } : {}),
		};
	}

	function normalizeWikiPage(value: Record<string, unknown>): WikiPage {
		return {
			pageId: String(value.pageId ?? ''),
			channelId: String(value.channelId ?? ''),
			title: String(value.title ?? ''),
			body: String(value.body ?? ''),
			authorUserId: Number(value.authorUserId ?? 0),
			createdAtMicros: Number(value.createdAtMicros ?? 0),
			updatedAtMicros: Number(value.updatedAtMicros ?? 0),
			isDeleted: Boolean(value.isDeleted),
			parentPageId: String(value.parentPageId ?? ''),
			slug: String(value.slug ?? ''),
			orderIndex: Number(value.orderIndex ?? 0),
		};
	}

	function normalizeWikiRevision(value: Record<string, unknown>): WikiRevision {
		return {
			revisionId: String(value.revisionId ?? ''),
			pageId: String(value.pageId ?? ''),
			channelId: String(value.channelId ?? ''),
			editorUserId: Number(value.editorUserId ?? 0),
			title: String(value.title ?? ''),
			body: String(value.body ?? ''),
			summary: String(value.summary ?? ''),
			createdAtMicros: Number(value.createdAtMicros ?? 0),
		};
	}

	/** `quiet`: looking again while the pages are shown. It says nothing, and a failure leaves what is there. */
	async function loadWiki(channelId: string, quiet = false): Promise<void> {
		if (disposed || (quiet && get(wikiChannelId) !== channelId)) return;
	 groupMembership.realm();
	 if (get(wikiChannelId) !== channelId) clear();
	 const requestId = ++loadRequestId;
		const token = getAuthToken();
		if (!token || !channelId) {
			wikiPages.set([]);
			wikiRevisions.set([]);
			wikiChannelId.set(null);
			return;
		}

		wikiChannelId.set(channelId);
	 const isCurrent = capture(channelId);
		if (!quiet) {
			wikiLoading.set(true);
			wikiError.set(null);
		}

		try {
			const res = await fetchChannel(channelId,
				`${apiBase()}/${encodeURIComponent(channelId)}/pages`,
				{ headers: headers() }
			);
			if (!res.ok) throw new Error(`Failed to load wiki: ${res.statusText}`);
			const data = await res.json();
			if (requestId !== loadRequestId || !isCurrent()) return;
			const pages: WikiPage[] = (data.pages || []).map((p: Record<string, unknown>) => normalizeWikiPage(p));
			loadFailed = false;
			wikiPages.set(pages.filter(page => !page.isDeleted));
		} catch (err) {
			if (requestId !== loadRequestId || !isCurrent() || quiet) return;
			loadFailed = true;
			wikiError.set(err instanceof Error ? err.message : 'Failed to load wiki pages');
			wikiPages.set([]);
		} finally {
			if (requestId === loadRequestId && isCurrent()) wikiLoading.set(false);
		}
	}

	/**
	 * What others wrote since, for a wiki that stays open. It says nothing while it runs or when it
	 * fails. `hold` is asked again when the answer is here: while a page is being edited nothing is
	 * replaced, because saving compares against the page as it was when the edit began, and a newer
	 * copy here would let the save overwrite somebody else's change without a word.
	 * Answers false when it was set aside and another look is still due.
	 */
	async function refresh(channelId: string, openPageId: () => string | null, hold: () => boolean): Promise<boolean> {
		const current = capture(channelId);
		if (!current()) return true;
		if (get(wikiLoading) || hold()) return false;
		const requestId = loadRequestId;
		const shown = get(wikiPages);
		const read = async (path: string, field: string): Promise<Record<string, unknown>[] | null> => {
			const res = await fetchChannel(channelId, `${apiBase()}/${encodeURIComponent(channelId)}/pages${path}`, { headers: headers() });
			const rows = res.ok ? (await res.json())[field] : null;
			return Array.isArray(rows) ? rows : null;
		};
		try {
			const pages = (await read('', 'pages'))?.map(normalizeWikiPage).filter(page => !page.isDeleted);
			if (!current() || requestId !== loadRequestId || get(wikiPages) !== shown || hold()) return false;
			if (!pages) return true;
			if (loadFailed) { loadFailed = false; wikiError.set(null); }
			if (JSON.stringify(pages) === JSON.stringify(shown)) return true;
			wikiPages.set(pages);

			const open = openPageId();
			const version = (list: WikiPage[]) => list.find((page) => page.pageId === open)?.updatedAtMicros;
			if (!open || version(pages) === undefined || version(pages) === version(shown)) return true;
			await loadRevisions(channelId, open);
		} catch { /* The next look tries again. What is on the page stays. */ }
		return true;
	}

	async function loadRevisions(channelId: string, pageId: string): Promise<void> {
		const requestId = ++revisionRequestId;
		const isCurrent = capture(channelId);
		if (!isCurrent()) return;
		// The versions of the same page stay until the answer is here, so its edit count does not jump.
		if (revisionsOf !== pageId) {
			revisionsOf = pageId;
			wikiRevisions.set([]);
			historyStatus.set('loading');
		} else if (get(historyStatus) !== 'ready') historyStatus.set('loading');
		try {
			const res = await fetchChannel(channelId,
				`${apiBase()}/${encodeURIComponent(channelId)}/pages/${encodeURIComponent(pageId)}/revisions`,
				{ headers: headers() }
			);
			if (!res.ok) throw new Error(`Failed to load revisions: ${res.statusText}`);
			const data = await res.json();
			if (requestId !== revisionRequestId || !isCurrent()) return;
			if (!Array.isArray(data.revisions)) throw new Error('Invalid history');
			const revisions: WikiRevision[] = data.revisions.map(normalizeWikiRevision);
			wikiRevisions.set(revisions.filter(row => (!row.channelId || row.channelId === channelId) && (!row.pageId || row.pageId === pageId))
				.sort((a, b) => a.createdAtMicros - b.createdAtMicros));
			historyStatus.set('ready');
		} catch {
			if (requestId !== revisionRequestId || !isCurrent()) return;
			historyStatus.set('failed');
			wikiRevisions.set([]);
		}
	}

	async function createWikiPage(
		channelId: string,
		data: { title: string; body: string; parentPageId?: string; slug?: string; orderIndex?: number },
		refused?: (refusal: WikiRefusal) => void
	): Promise<WikiPage | null> {
	 const isCurrent = capture(channelId);
	 if (!isCurrent()) return null;
		try {
			const res = await fetchChannel(channelId,
				`${apiBase()}/${encodeURIComponent(channelId)}/pages`,
				{
					method: 'POST',
					headers: headers(),
					body: JSON.stringify(data),
				}
			);
			if (!res.ok) {
				refused?.(await refusalOf(res));
				throw new Error(`Failed to create page: ${res.statusText}`);
			}
			const page: WikiPage = normalizeWikiPage(await res.json());
			// Preserve the acknowledgement for a draft transaction without mutating a retired view.
			if (!isCurrent()) return page;
			wikiError.set(null);
			wikiPages.update((ps) => [...ps, page]);
			return page;
		} catch (err) {
	 if (!isCurrent()) return null;
			wikiError.set(err instanceof Error ? err.message : 'Failed to create page');
			return null;
		}
	}

	async function updateWikiPage(
		channelId: string,
		pageId: string,
		data: { expectedUpdatedAtMicros: number; title?: string; body?: string; parentPageId?: string; slug?: string; orderIndex?: number },
		refused?: (refusal: WikiRefusal) => void
	): Promise<WikiPage | null> {
	 const isCurrent = capture(channelId);
	 if (!isCurrent()) return null;
		try {
			const res = await fetchChannel(channelId,
				`${apiBase()}/${encodeURIComponent(channelId)}/pages/${encodeURIComponent(pageId)}`,
				{
					method: 'PUT',
					headers: headers(),
					body: JSON.stringify(data),
				}
			);
			if (!res.ok) {
				refused?.(await refusalOf(res));
				throw new Error(res.status === 409
					? 'This wiki page changed. Your draft is still here; reload the page before saving.'
					: `Failed to update page: ${res.statusText}`);
			}
			const page: WikiPage = normalizeWikiPage(await res.json());
			// Preserve the acknowledgement for a draft transaction without mutating a retired view.
			if (!isCurrent()) return page;
			wikiError.set(null);
			wikiPages.update((ps) => ps.map((p) => (p.pageId === page.pageId ? page : p)));
			return page;
		} catch (err) {
	 if (!isCurrent()) return null;
			wikiError.set(err instanceof Error ? err.message : 'Failed to update page');
			return null;
		}
	}

	/** Deletes the page as it was shown: if someone changed it since, the server refuses and nothing is lost. */
	async function deleteWikiPage(
		channelId: string,
		page: Pick<WikiPage, 'pageId' | 'updatedAtMicros'>
	): Promise<{ ok: true } | { ok: false; reason: 'changed' | 'refused' | 'failed'; detail: string }> {
		const isCurrent = capture(channelId);
		if (!isCurrent()) return { ok: false, reason: 'failed', detail: '' };
		try {
			const res = await fetchChannel(channelId,
				`${apiBase()}/${encodeURIComponent(channelId)}/pages/${encodeURIComponent(page.pageId)}?expectedUpdatedAtMicros=${page.updatedAtMicros}`,
				{ method: 'DELETE', headers: headers() }
			);
			// Already gone (someone else deleted it): the result is what was asked for.
			if (!res.ok && res.status !== 404) {
				const payload = await res.json().catch(() => null);
				const detail = typeof payload?.error === 'string' ? payload.error : '';
				return { ok: false, reason: res.status === 409 ? 'changed' : res.status === 403 ? 'refused' : 'failed', detail };
			}
			if (isCurrent()) wikiPages.update((pages) => pages.filter((entry) => entry.pageId !== page.pageId));
			return { ok: true };
		} catch (err) {
			return { ok: false, reason: 'failed', detail: err instanceof Error ? err.message : '' };
		}
	}

	function findWikiAuthor(userId: number): User | undefined {
		// Those who are here now, then everybody: whoever wrote a page is often away, and a bot always is.
		return [...get(users), ...get(serverMembers)].find((u) => u.dbUserId === userId);
	}

	function formatWikiTime(micros: number): string {
		if (!Number.isFinite(micros) || micros <= 0) return '—';
		const ms = micros > 1e14 ? Math.floor(micros / 1000) : micros;
		const now = Date.now();
		const diff = now - ms;
		const seconds = Math.floor(diff / 1000);
		const minutes = Math.floor(seconds / 60);
		const hours = Math.floor(minutes / 60);
		const days = Math.floor(hours / 24);

		if (seconds < 60) return 'just now';
		if (minutes < 60) return `${minutes}m ago`;
		if (hours < 24) return `${hours}h ago`;
		if (days < 7) return `${days}d ago`;
		try {
			return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(new Date(ms));
		} catch {
			return `${days}d ago`;
		}
	}

	return { wikiPagesStore, wikiRevisionsStore, historyStatus, wikiLoadingStore, wikiErrorStore, loadWiki, refresh, loadRevisions, createWikiPage, updateWikiPage, deleteWikiPage, findWikiAuthor, formatWikiTime, dispose };
}

// Compatibility facade for non-view callers and presentation helpers.
export const { wikiPagesStore, wikiRevisionsStore, wikiLoadingStore, wikiErrorStore, loadWiki, loadRevisions, createWikiPage, updateWikiPage, findWikiAuthor, formatWikiTime } = createWikiWorkspace();
