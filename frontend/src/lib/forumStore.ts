import { signUploadUrl } from './fileLinks/uploadLinkStore';
import { plainUploadText } from './fileLinks/uploadLinks';
import { writable, get } from 'svelte/store';
import { getAuthToken, onAuthSessionCleared } from '$lib/authSession';
import { fetchChannel } from './api/channelAccess';
import { getServerUrl } from '$lib/serverUrl';
import { groupMembership } from './groupAccess';
import { limitRefusalText } from './limitRefusal';
import type { User } from './socket-types';
import { forumBody } from './forumBody';
import type { ForumTry } from './forumDraftState';
import { RequestTimeoutError } from './apiRequest';
import { _ } from './i18n';
import { forumAuthors } from './forumIdentity';
import { holdPieces, typedCover, veiled } from './hiddenWords';
import { labelsAsSaved, labelsOf, sameLabel, type ForumLabel } from './forumLabels';
import { readForumExtras, type ForumExtras } from './forumExtras';

export interface ForumAttachment {
	url: string;
	name: string;
	size?: number;
	mime?: string;
}

export interface ForumPost {
	post_id: string;
	thread_id: string;
	channel_id: string;
	author_user_id: number;
	body: string;
	created_at_micros: number;
	edited_at_micros?: number;
	is_deleted: boolean;
	is_thread_starter: boolean;
	title: string;
	tags: string[];
	votes_up: number;
	votes_down: number;
	/** The caller's own vote, as the server has it. */
	my_vote?: 'up' | 'down';
	/** An older server: it adds every vote and does not say which one is yours. */
	vote_final?: boolean;
	/** The part of the score that came from AI accounts. */
	ai_votes: number;
	/** AI accounts voted, and this human space does not count them. */
	ai_votes_left_out: boolean;
	/** The part of the score from before the server recorded who voted. */
	unattributed_votes: number;
	is_solution: boolean;
	category?: string;
	attachments?: ForumAttachment[];
	/** On a thread in the list: how many replies it has. An older server does not say. */
	reply_count?: number;
	last_reply_at_micros?: number;
	last_reply_user_id?: number;
	/** On a thread in the list: one of its replies is marked as the solution. */
	has_solution?: boolean;
}

/**
 * The thread as the list shows it, with what its loaded replies say. The same object when
 * nothing changed, and untouched when the server never counted replies or the replies are not all here.
 */
export function withRepliesOf(thread: ForumPost, posts: readonly ForumPost[] | undefined): ForumPost {
	if (thread.reply_count === undefined || !posts?.some((post) => post.post_id === thread.post_id)) return thread;
	const replies = posts.filter((post) => post.post_id !== thread.post_id && !post.is_deleted);
	const last = replies.reduce<ForumPost | undefined>((newest, post) => (newest && newest.created_at_micros > post.created_at_micros ? newest : post), undefined);
	const next: ForumPost = {
		...thread,
		reply_count: replies.length,
		last_reply_at_micros: last?.created_at_micros,
		last_reply_user_id: last?.author_user_id,
		has_solution: replies.some((post) => post.is_solution),
	};
	const same = next.reply_count === thread.reply_count && next.last_reply_at_micros === thread.last_reply_at_micros
		&& next.last_reply_user_id === thread.last_reply_user_id && next.has_solution === thread.has_solution;
	return same ? thread : next;
}

// A refused change shows the server's reason when it sent one.
async function refusalReason(res: Response, fallback: string): Promise<string> {
	try {
		const body = await res.json();
		const limit = limitRefusalText(body);
		if (limit) return limit;
		if (typeof body?.error === 'string' && body.error.trim()) return body.error;
	} catch {
		// Not JSON: keep the fallback.
	}
	return fallback;
}

const noAnswer = (cause: unknown): boolean => cause instanceof TypeError || cause instanceof RequestTimeoutError;
/** What a form says when its post was not accepted. Without an answer nobody knows whether it was. */
const whyNotPosted = (cause: unknown, fallback: string): string =>
	noAnswer(cause) ? get(_)('refused.no_answer') : cause instanceof Error ? cause.message : fallback;

// Each mounted Forum owns its navigation and request lifetime.
export function createForumWorkspace() {
	const forumThreads = writable<ForumPost[]>([]);
	const forumPostsByThread = writable<Map<string, ForumPost[]>>(new Map());
	/** The server has said which threads there are. An empty list alone can also be one that failed to load. */
	const forumThreadsLoaded = writable(false);
	const forumLoading = writable(false);
	const forumError = writable<string | null>(null);
	const forumSelectedThreadId = writable<string | null>(null);
	const forumChannelId = writable<string | null>(null);
	/** Null until it is loaded, and on a server from before labels and awards. */
	const forumExtras = writable<ForumExtras | null>(null);

	const forumThreadsStore = forumThreads;
	const forumThreadsLoadedStore = forumThreadsLoaded;
	const forumPostsByThreadStore = forumPostsByThread;
	const forumLoadingStore = forumLoading;
	const forumErrorStore = forumError;
	const forumSelectedThreadIdStore = forumSelectedThreadId;
	const forumExtrasStore = forumExtras;

	let generation = 0;
	let disposed = false;
	// Votes given in this view. An answer that was asked for before a vote may arrive after it, and an
	// older server never says which vote is the viewer's.
	const votes = new Map<string, { post: ForumPost; at: number }>();
	let voteCount = 0;
	function withVotes(post: ForumPost, askedAt: number): ForumPost {
		const vote = votes.get(post.post_id);
		if (!vote) return post;
		const { my_vote, votes_up, votes_down, ai_votes, ai_votes_left_out, unattributed_votes } = vote.post;
		if (vote.at > askedAt) return { ...post, my_vote, votes_up, votes_down, ai_votes, ai_votes_left_out, unattributed_votes };
		return post.vote_final ? { ...post, my_vote } : post;
	}
	// Threads being opened right now: their posts may have been read just before a change.
	let openingPosts = 0;
	function clear() {
	 generation += 1;
	 votes.clear();
	 forumThreads.set([]); forumThreadsLoaded.set(false); forumPostsByThread.set(new Map());
	 forumSelectedThreadId.set(null); forumChannelId.set(null);
	 forumLoading.set(false); forumError.set(null); forumExtras.set(null);
	}
	function capture(channelId: string) {
	 const version = generation, token = getAuthToken(), server = getServerUrl();
	 return () => !disposed && generation === version && get(forumChannelId) === channelId
	  && getAuthToken() === token && getServerUrl() === server;
	}
	const stopAuth = onAuthSessionCleared((server) => { if (server === getServerUrl()) clear(); });
	const stopContext = groupMembership.onContextChanged(clear);
	const stopRevocation = groupMembership.onRevoked(event => {
	 if (event.channelId === get(forumChannelId)) clear();
	});
	function dispose() { disposed = true; clear(); stopAuth(); stopContext(); stopRevocation(); }

	function apiBase(): string {
		return `${getServerUrl()}/api/forum`;
	}

	function headers(): Record<string, string> {
		const token = getAuthToken();
		return {
			'Content-Type': 'application/json',
			...(token ? { Authorization: `Bearer ${token}` } : {}),
		};
	}

	// Forum posts live in a dedicated WabiDB forum table/projection (ForumPostRecord),
	// not in chat messages — the API payloads accept only body/title/tags/category.
	// Images uploaded via the chat resumable path persist as `![name](url)` markdown
	// appended to `body`; these helpers build and parse that markdown client-side.
	// A link is matched with all of its words, without a second part: a picture in them stays where it is.
	const FORUM_IMAGE_MARKDOWN_RE = /\[(?:[^\[\]\n]|!\[[^\]\n]*\]\([^)\s]+\))*\]\([^)\s]+\)|!\[([^\]\n]*)\]\(([^)\s]+)\)/g;

	/** A picture between ||marks||, or under a cover typed as a tag, is not among them: it stays in the text, under its cover. */
	function extractForumAttachments(body: string): ForumAttachment[] {
		const out: ForumAttachment[] = [];
		if (!body) return out;
		const open = veiled(body);
		FORUM_IMAGE_MARKDOWN_RE.lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = FORUM_IMAGE_MARKDOWN_RE.exec(open)) !== null) {
			const name = match[1] || 'image';
			const url = match[2];
			if (url && !out.some((a) => a.url === url)) {
				out.push({ url, name, mime: 'image/*' });
			}
		}
		return out;
	}

	function stripForumImageMarkdown(body: string): string {
		if (!body) return body;
		// Global regexes carry lastIndex between calls — reset before use or
		// alternating calls skip matches (images silently vanish on refresh).
		FORUM_IMAGE_MARKDOWN_RE.lastIndex = 0;
		const strip = (part: string): string => {
			const { held, whole } = holdPieces(part);
			return whole(held
				.replace(FORUM_IMAGE_MARKDOWN_RE, (found: string, _name?: string, url?: string) => (url === undefined ? found : ''))
				.replace(/\n{3,}/g, '\n\n'));
		};
		const typed = typedCover(body);
		return (typed ? strip(body.slice(0, typed.from)) + body.slice(typed.from, typed.to) + strip(body.slice(typed.to)) : strip(body)).trim();
	}

	function resolveForumFileUrl(url: string): string {
		if (!url) return '';
		if (/^(https?:|data:|blob:)/i.test(url)) return url;
		const base = getServerUrl().replace(/\/+$/, '');
		const path = url.startsWith('/') ? url : `/${url}`;
		return signUploadUrl(`${base}${path}`);
	}

	function formatForumFileSize(bytes?: number): string {
		if (bytes == null || Number.isNaN(bytes)) return '';
		if (bytes < 1024) return `${bytes} B`;
		const kb = bytes / 1024;
		if (kb < 1024) return `${kb.toFixed(1)} KB`;
		return `${(kb / 1024).toFixed(2)} MB`;
	}

	function mapForumPost(t: Record<string, unknown>): ForumPost {
		const body = String(t.body ?? '');
		return {
			post_id: String(t.post_id ?? ''),
			thread_id: String(t.thread_id ?? ''),
			channel_id: String(t.channel_id ?? ''),
			author_user_id: Number(t.author_user_id ?? 0),
			body,
			created_at_micros: Number(t.created_at_micros ?? 0),
			edited_at_micros: t.edited_at_micros != null ? Number(t.edited_at_micros) : undefined,
			is_deleted: Boolean(t.is_deleted),
			is_thread_starter: Boolean(t.is_thread_starter),
			title: String(t.title ?? ''),
			tags: Array.isArray(t.tags) ? t.tags.map(String) : [],
			votes_up: Number(t.votes_up ?? 0),
			votes_down: Number(t.votes_down ?? 0),
			my_vote: t.my_vote === 'up' || t.my_vote === 'down' ? t.my_vote : undefined,
			vote_final: !('my_vote' in t) || undefined,
			ai_votes: Number(t.ai_votes_up ?? 0) + Number(t.ai_votes_down ?? 0),
			ai_votes_left_out: Boolean(t.ai_votes_left_out),
			unattributed_votes: Number(t.unattributed_up ?? 0) + Number(t.unattributed_down ?? 0),
			is_solution: Boolean(t.is_solution),
			category: t.category != null ? String(t.category) : undefined,
			attachments: extractForumAttachments(body),
			reply_count: t.reply_count != null ? Number(t.reply_count) : undefined,
			last_reply_at_micros: t.last_reply_at_micros != null ? Number(t.last_reply_at_micros) : undefined,
			last_reply_user_id: t.last_reply_user_id != null ? Number(t.last_reply_user_id) : undefined,
			has_solution: t.has_solution != null ? Boolean(t.has_solution) : undefined,
		};
	}

	/** The open thread knows its replies first: its row in the list says the same. */
	function countReplies(threadId: string): void {
		const posts = get(forumPostsByThread).get(threadId);
		const threads = get(forumThreads);
		const next = threads.map((thread) => (thread.thread_id === threadId ? withRepliesOf(thread, posts) : thread));
		if (next.some((thread, index) => thread !== threads[index])) forumThreads.set(next);
	}

	/** `quiet`: looking again while the list is shown. It says nothing, and a failure leaves what is there. */
	async function loadThreads(channelId: string, quiet = false): Promise<void> {
		if (disposed) return;
	 groupMembership.realm();
	 const changed = get(forumChannelId) !== channelId;
	 if (quiet && changed) return;
	 if (changed) clear();
	 else if (!quiet) generation += 1;
	 const token = getAuthToken();
		if (!token || !channelId) {
			forumThreads.set([]);
			forumThreadsLoaded.set(false);
			forumPostsByThread.set(new Map());
			forumChannelId.set(null);
			return;
		}

		forumChannelId.set(channelId);
	 const isCurrent = capture(channelId);
		if (!quiet) {
			forumLoading.set(true);
			forumError.set(null);
		}
		const askedAt = voteCount;

		try {
			const res = await fetchChannel(channelId, `${apiBase()}/${encodeURIComponent(channelId)}/threads`, {
				headers: headers(),
			});
			if (!res.ok) throw new Error(`Failed to load threads: ${res.statusText}`);
			const data = await res.json();
	 if (!isCurrent()) return;
			const threads: ForumPost[] = (data.threads || []).map((t: Record<string, unknown>) =>
				withVotes(mapForumPost(t), askedAt)
			);
			forumThreads.set(threads);
			forumThreadsLoaded.set(true);
		} catch (err) {
	 if (!isCurrent() || quiet) return;
			forumError.set(err instanceof Error ? err.message : 'Failed to load forum threads');
			forumThreads.set([]);
			forumThreadsLoaded.set(false);
		} finally {
			if (isCurrent() && !quiet) forumLoading.set(false);
		}
	}

	/** Labels, scores and awards. A failure is silent: the threads are there without them. */
	async function loadExtras(channelId: string): Promise<void> {
		const isCurrent = capture(channelId);
		if (!isCurrent()) return;
		try {
			const res = await fetchChannel(channelId, `${apiBase()}/${encodeURIComponent(channelId)}/extras`, { headers: headers() });
			if (!res.ok) return;
			const extras = readForumExtras(await res.json());
			if (isCurrent()) forumExtras.set(extras);
		} catch { /* The next look tries again. */ }
	}

	/** One change of labels or awards, with the server's reason when it refuses. */
	async function changeExtras(channelId: string, method: string, path: string, body?: unknown): Promise<boolean> {
		const isCurrent = capture(channelId);
		if (!isCurrent()) return false;
		try {
			const res = await fetchChannel(channelId, `${apiBase()}/${encodeURIComponent(channelId)}/${path}`, {
				method, headers: headers(), body: body === undefined ? undefined : JSON.stringify(body)
			});
			if (!res.ok) throw new Error(await refusalReason(res, `The server refused it: ${res.statusText}`));
			if (!isCurrent()) return false;
			forumError.set(null);
			await loadExtras(channelId);
			return true;
		} catch (err) {
			if (isCurrent()) forumError.set(err instanceof Error ? err.message : 'The change was not saved');
			return false;
		}
	}

	function saveLabels(channelId: string, labels: ForumLabel[]): Promise<boolean> {
		return changeExtras(channelId, 'PUT', 'labels', { labels });
	}

	function giveAward(channelId: string, threadId: string, postId: string, why: string): Promise<boolean> {
		return changeExtras(channelId, 'POST', `threads/${encodeURIComponent(threadId)}/posts/${encodeURIComponent(postId)}/award`, { why });
	}

	function takeOffAward(channelId: string, awardId: string): Promise<boolean> {
		return changeExtras(channelId, 'DELETE', `awards/${encodeURIComponent(awardId)}`);
	}

	async function loadPosts(channelId: string, threadId: string, quiet = false): Promise<void> {
	 const isCurrent = capture(channelId);
	 if (!isCurrent()) return;
		const askedAt = voteCount;
		openingPosts += 1;
		try {
			const res = await fetchChannel(channelId,
				`${apiBase()}/${encodeURIComponent(channelId)}/threads/${encodeURIComponent(threadId)}/posts`,
				{ headers: headers() }
			);
			if (!res.ok) throw new Error(`Failed to load posts: ${res.statusText}`);
			const data = await res.json();
	 if (!isCurrent()) return;
			const posts: ForumPost[] = (data.posts || []).map((p: Record<string, unknown>) =>
				withVotes(mapForumPost(p), askedAt)
			);
			forumPostsByThread.update((map) => {
				const next = new Map(map);
				next.set(threadId, posts);
				return next;
			});
			countReplies(threadId);
		} catch (err) {
	 if (!isCurrent() || quiet) return;
			forumError.set(err instanceof Error ? err.message : 'Failed to load posts');
		} finally {
			openingPosts -= 1;
		}
	}

	/**
	 * What others wrote since, for a page that stays open. It says nothing while it runs or
	 * when it fails, and it steps back when the reader's own change landed in the meantime;
	 * it then answers false, because another look is still due.
	 */
	async function refresh(channelId: string): Promise<boolean> {
		const isCurrent = capture(channelId);
		if (!isCurrent()) return true;
		if (get(forumLoading) || openingPosts > 0) return false;
		const askedAt = voteCount;
		const read = async (path: string, field: string): Promise<ForumPost[] | null> => {
			const res = await fetchChannel(channelId, `${apiBase()}/${encodeURIComponent(channelId)}/threads${path}`, { headers: headers() });
			if (!res.ok) return null;
			const rows = (await res.json())[field];
			return Array.isArray(rows) ? rows.map((row: Record<string, unknown>) => withVotes(mapForumPost(row), askedAt)) : null;
		};
		const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
		try {
			const shownThreads = get(forumThreads);
			const threads = await read('', 'threads');
			if (!isCurrent()) return false;
			const steppedBack = threads !== null && get(forumThreads) !== shownThreads;
			if (threads && !steppedBack && !same(threads, shownThreads)) forumThreads.set(threads);
			if (threads && !steppedBack) forumThreadsLoaded.set(true);

			const open = get(forumThreads).find((thread) => thread.post_id === get(forumSelectedThreadId))?.thread_id;
			const shownPosts = open ? get(forumPostsByThread).get(open) : undefined;
			if (!open || !shownPosts) return !steppedBack && openingPosts === 0;
			const posts = await read(`/${encodeURIComponent(open)}/posts`, 'posts');
			if (!isCurrent() || (posts && get(forumPostsByThread).get(open) !== shownPosts)) return false;
			if (posts && !same(posts, shownPosts)) forumPostsByThread.update((map) => new Map(map).set(open, posts));
			if (posts) countReplies(open);
			return !steppedBack;
		} catch { /* The next look tries again. What is on the page stays. */ }
		return true;
	}

	/**
	 * A post this person sent without getting an answer: here it is, if it arrived. The server knows a post by
	 * no number, so without this look it would be posted twice. Throws when there is no answer again.
	 */
	async function findSent(channelId: string, threadId: string | null, author: number, tried: ForumTry): Promise<ForumPost | null> {
		const res = await fetchChannel(channelId, `${apiBase()}/${encodeURIComponent(channelId)}/threads${threadId ? `/${encodeURIComponent(threadId)}/posts` : ''}`, { headers: headers() });
		if (res.status === 404) return null;
		if (!res.ok) throw Object.assign(new Error(await refusalReason(res, get(_)('refused.not_saved'))), { refused: true });
		const rows: Record<string, unknown>[] = (await res.json())[threadId ? 'posts' : 'threads'] ?? [];
		return rows.map(mapForumPost).find((post) => post.author_user_id === author && !post.is_deleted && post.created_at_micros > tried.after
			&& plainUploadText(post.body.trim()) === plainUploadText(tried.body.trim()) && (!tried.title || post.title.trim() === tried.title)) ?? null;
	}

	async function createThread(
		channelId: string,
		body: string,
		title?: string,
		tags?: string[],
		category?: string,
		attachments?: ForumAttachment[]
	): Promise<ForumPost | null> {
	 const isCurrent = capture(channelId);
	 if (!isCurrent()) return null;
		try {
			const res = await fetchChannel(channelId, `${apiBase()}/${encodeURIComponent(channelId)}/threads`, {
				method: 'POST',
				headers: headers(),
				body: JSON.stringify({
					title,
					body: forumBody(body, attachments || []),
					tags,
					category,
				}),
			});
			if (!res.ok) throw new Error(await refusalReason(res, `Failed to create thread: ${res.statusText}`));
			const post: ForumPost = mapForumPost(await res.json());
			// Keep the server acknowledgement for an existing draft transaction,
			// but never write the result into a retired view.
			if (!isCurrent()) return post;
			forumError.set(null);
			// Nobody has answered yet; the server says so only in the list.
			if (get(forumThreads).some((t) => t.reply_count !== undefined)) Object.assign(post, { reply_count: 0, has_solution: false });
			// A refresh may have brought it already.
			forumThreads.update((ts) => [post, ...ts.filter((t) => t.post_id !== post.post_id)]);
			return post;
		} catch (err) {
	 if (!isCurrent()) return null;
			forumError.set(whyNotPosted(err, 'Failed to create thread'));
			return null;
		}
	}

	async function createPost(
		channelId: string,
		threadId: string,
		body: string,
		tags?: string[],
		attachments?: ForumAttachment[]
	): Promise<ForumPost | null> {
	 const isCurrent = capture(channelId);
	 if (!isCurrent()) return null;
		try {
			const res = await fetchChannel(channelId,
				`${apiBase()}/${encodeURIComponent(channelId)}/threads/${encodeURIComponent(threadId)}/posts`,
				{
					method: 'POST',
					headers: headers(),
					body: JSON.stringify({ body: forumBody(body, attachments || []), tags }),
				}
			);
			if (!res.ok) throw new Error(await refusalReason(res, `Failed to create post: ${res.statusText}`));
			const post: ForumPost = mapForumPost(await res.json());
			// Keep the server acknowledgement for an existing draft transaction,
			// but never write the result into a retired view.
			if (!isCurrent()) return post;
			forumError.set(null);
			forumPostsByThread.update((map) => {
				const next = new Map(map);
				const existing = next.get(threadId) || [];
				next.set(threadId, [...existing.filter((p) => p.post_id !== post.post_id), post]);
				return next;
			});
			countReplies(threadId);
			return post;
		} catch (err) {
	 if (!isCurrent()) return null;
			forumError.set(whyNotPosted(err, 'Failed to create post'));
			return null;
		}
	}

	async function votePost(
		channelId: string,
		threadId: string,
		postId: string,
		direction: 'up' | 'down'
	): Promise<ForumPost | null> {
	 const isCurrent = capture(channelId);
	 if (!isCurrent()) return null;
		try {
			const res = await fetchChannel(channelId,
				`${apiBase()}/${encodeURIComponent(channelId)}/threads/${encodeURIComponent(threadId)}/posts/${encodeURIComponent(postId)}/vote`,
				{
					method: 'POST',
					headers: headers(),
					body: JSON.stringify({ direction }),
				}
			);
			if (!res.ok) throw new Error(await refusalReason(res, `Failed to vote: ${res.statusText}`));
			const post: ForumPost = mapForumPost(await res.json());
	 if (!isCurrent()) return null;
			if (post.vote_final) post.my_vote = direction;
			votes.set(postId, { post, at: ++voteCount });
			updatePostInStore(threadId, post);
			return post;
		} catch (err) {
	 if (!isCurrent()) return null;
			forumError.set(err instanceof Error ? err.message : 'Failed to vote');
			return null;
		}
	}

	async function markSolution(
		channelId: string,
		threadId: string,
		postId: string
	): Promise<ForumPost | null> {
	 const isCurrent = capture(channelId);
	 if (!isCurrent()) return null;
		try {
			const res = await fetchChannel(channelId,
				`${apiBase()}/${encodeURIComponent(channelId)}/threads/${encodeURIComponent(threadId)}/posts/${encodeURIComponent(postId)}/solution`,
				{
					method: 'POST',
					headers: headers(),
				}
			);
			if (!res.ok) throw new Error(await refusalReason(res, `Failed to mark solution: ${res.statusText}`));
			const post: ForumPost = mapForumPost(await res.json());
	 if (!isCurrent()) return null;
			updatePostInStore(threadId, post);
			return post;
		} catch (err) {
	 if (!isCurrent()) return null;
			forumError.set(err instanceof Error ? err.message : 'Failed to mark solution');
			return null;
		}
	}

	async function updateForumPost(
		channelId: string,
		threadId: string,
		postId: string,
		patch: { title?: string; body?: string; tags?: string[]; category?: string }
	): Promise<ForumPost | null> {
	 const isCurrent = capture(channelId);
	 if (!isCurrent()) return null;
		try {
			const current =
				get(forumThreads).find((t) => t.post_id === postId) ||
				(get(forumPostsByThread).get(threadId) || []).find((p) => p.post_id === postId);
			const res = await fetchChannel(channelId,
				`${apiBase()}/${encodeURIComponent(channelId)}/threads/${encodeURIComponent(threadId)}/posts/${encodeURIComponent(postId)}`,
				{
					method: 'PUT',
					headers: headers(),
					body: JSON.stringify({
						body: patch.body ?? current?.body ?? '',
						title: patch.title ?? current?.title ?? null,
						tags: patch.tags ?? current?.tags ?? null,
						// The server takes a missing category for "none".
						category: patch.category ?? current?.category ?? null,
					}),
				}
			);
			if (!res.ok) throw new Error(await refusalReason(res, `Failed to update post: ${res.statusText}`));
			const post: ForumPost = mapForumPost(await res.json());
	 if (!isCurrent()) return null;
			updatePostInStore(threadId, post);
			return post;
		} catch (err) {
	 if (!isCurrent()) return null;
			forumError.set(err instanceof Error ? err.message : 'Failed to update post');
			return null;
		}
	}

	async function deleteForumPost(channelId: string, threadId: string, postId: string): Promise<boolean> {
	 const isCurrent = capture(channelId);
	 if (!isCurrent()) return false;
	 try {
	  const response = await fetchChannel(channelId, `${apiBase()}/${encodeURIComponent(channelId)}/threads/${encodeURIComponent(threadId)}/posts/${encodeURIComponent(postId)}`, { method: 'DELETE', headers: headers() });
	  if (!response.ok) throw new Error(await refusalReason(response, `Could not delete post (${response.status}).`));
	  const result = await response.json();
	  if (!isCurrent()) return false;
	  if (result.deleted !== true) throw new Error('The server did not confirm deletion.');
	  forumThreads.update(items => items.filter(item => item.post_id !== postId));
	  forumPostsByThread.update(items => { const next = new Map(items); next.set(threadId, (next.get(threadId) || []).filter(item => item.post_id !== postId)); return next; });
	  countReplies(threadId);
	  if (!get(forumThreads).some(item => item.thread_id === threadId) && get(forumSelectedThreadId) === threadId) forumSelectedThreadId.set(null);
	  forumError.set(null);
	  return true;
	 } catch (error) {
	  if (isCurrent()) forumError.set(error instanceof Error ? error.message : 'Could not delete post.');
	  return false;
	 }
	}

	/** One thread at a time, so a failure can land part-way: the others keep the old name. */
	async function renameForumLabel(channelId: string, from: string, to: string): Promise<boolean> {
		const name = to.trim();
		if (!name || name === from) return false;
		const targets = get(forumThreads).filter((t) => labelsOf(t).some((label) => sameLabel(label, from)));
		let ok = true;
		for (const t of targets) {
			const labels = labelsOf(t).map((label) => (sameLabel(label, from) ? name : label));
			if (!(await updateForumPost(channelId, t.thread_id, t.post_id, labelsAsSaved(labels)))) ok = false;
		}
		if (ok && targets.length > 0) await loadThreads(channelId, true);
		return ok && targets.length > 0;
	}

	function updatePostInStore(threadId: string, answered: ForumPost): void {
		const updated = withVotes(answered, voteCount);
		forumPostsByThread.update((map) => {
			const next = new Map(map);
			const existing = next.get(threadId) || [];
			next.set(
				threadId,
				existing.map((p) => (p.post_id === updated.post_id ? updated : p))
			);
			return next;
		});
		forumThreads.update((ts) =>
			ts.map((t) => (t.post_id === updated.post_id
				? { ...updated, reply_count: t.reply_count, last_reply_at_micros: t.last_reply_at_micros, last_reply_user_id: t.last_reply_user_id, has_solution: t.has_solution }
				: t))
		);
		countReplies(threadId);
	}

	function findAuthor(userId: number): User | undefined {
		return get(forumAuthors).get(userId);
	}

	function formatForumTime(micros: number): string {
		const ms = micros > 1e12 ? Math.floor(micros / 1000) : micros;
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

	function categorizeThread(post: ForumPost): string {
		if (post.category) return post.category;
		if (post.tags.length > 0) return post.tags[0];
		return 'General';
	}

	function tagClass(tag: string): string {
		const lower = tag.toLowerCase();
		if (lower === 'bug') return 'forum-tag-bug';
		if (lower === 'feature') return 'forum-tag-feature';
		if (lower === 'discussion') return 'forum-tag-discussion';
		return '';
	}

	return { forumThreadsStore, forumThreadsLoadedStore, forumPostsByThreadStore, forumLoadingStore, forumErrorStore, forumSelectedThreadIdStore, extractForumAttachments, stripForumImageMarkdown, resolveForumFileUrl, formatForumFileSize, loadThreads, loadPosts, refresh, findSent, createThread, createPost, votePost, markSolution, updateForumPost, deleteForumPost, renameForumLabel, findAuthor, formatForumTime, categorizeThread, tagClass, forumExtrasStore, loadExtras, saveLabels, giveAward, takeOffAward, dispose };
}

// Compatibility facade for non-view callers and pure presentation helpers.
export const { forumThreadsStore, forumPostsByThreadStore, forumLoadingStore, forumErrorStore, forumSelectedThreadIdStore, extractForumAttachments, stripForumImageMarkdown, resolveForumFileUrl, formatForumFileSize, loadThreads, loadPosts, createThread, createPost, votePost, markSolution, updateForumPost, deleteForumPost, renameForumLabel, findAuthor, formatForumTime, categorizeThread, tagClass } = createForumWorkspace();
