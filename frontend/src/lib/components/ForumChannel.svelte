<script lang="ts">
	import { _ } from '$lib/i18n';
	import ProfileMedia from './ProfileMedia.svelte';
	import { mediaUrl } from '$lib/mediaUrl';
	import ForumBody from './ForumBody.svelte';
	import { forumAuthors, canManageForumPost as canManagePostByRank } from '$lib/forumIdentity';
	import { canVoteOnPosts } from '$lib/messagePermissions';
	import { staffPeerActions } from '$lib/staffPeerActions';
	import type { User } from '$lib/socket-types';
	import { onDestroy, onMount, tick } from 'svelte';
	import { isMobile } from '$lib/layoutStoreStates';
	import { closeOnBack } from '$lib/actions/closeOnBack';
	import { get } from 'svelte/store';
	import { currentChannel, channels, currentUser } from '$lib/socket';
	import { createForumWorkspace, type ForumPost } from '$lib/forumStore';
	import { watchRoom, type RoomWatch } from '$lib/roomChanges';
	import { inkFor } from '$lib/theme/identity';
	import { confirmAction } from '$lib/confirm';
	import { clip, plainWords } from '$lib/forumPreview';
	import { forumReadChanges, forumReadMarks, markForumRead } from '$lib/forumRead';
	import {
		forumActionCopy,
		forumCanMarkSolution,
		forumFilterCategories,
		forumHasNewReplies,
		forumMillis,
		forumQuote,
		forumRenameCopy,
		forumRowsShowCategory,
		forumScore,
		forumSorts,
		forumVersionNote,
		forumVoteLabel,
		forumVoteSourceNote,
		forumVoteState,
		sortForumThreads,
		type ForumAction,
		type ForumSort
	} from '$lib/forumView';
	import { forumShareItems } from '$lib/forumMenus';
	import type { MenuEntry } from './context-menu/ContextMenu.svelte';
	import Icon from './ui/Icon.svelte';
	import Menu from './ui/Menu.svelte';
	import Notice from './ui/Notice.svelte';
	import Skeleton from './ui/Skeleton.svelte';
	import LoadLine from './ui/LoadLine.svelte';
	import EmptyState from './ui/EmptyState.svelte';
	import Tooltip from './ui/Tooltip.svelte';
	const forumWorkspace = createForumWorkspace();
	const { forumThreadsStore, forumPostsByThreadStore, forumLoadingStore, forumErrorStore, forumSelectedThreadIdStore, loadThreads, loadPosts, refresh, createThread, createPost, votePost, markSolution, renameForumCategory, deleteForumPost, formatForumTime, getDefaultCategories, categorizeThread, extractForumAttachments, resolveForumFileUrl, stripForumImageMarkdown, formatForumFileSize } = forumWorkspace;

	import ForumPostRow from './ForumPostRow.svelte';
	import ForumReply from './ForumReply.svelte';
	import ForumJumps from './ForumJumps.svelte';
	import ForumComposer from './ForumComposer.svelte';
	import { initObjectRefRegistry, registerObjectRef, slugify } from '$lib/objectRefRegistry';
	import { pendingNav, takePendingNav } from '$lib/pendingNav';

	export let channelId: string | undefined = undefined;
	export let draftSurface = 'center';
	export let previewPostId: string | undefined = undefined;
	$: effectiveChannel = channelId || $currentChannel;

	$: activeChannel = $channels.find((ch) => ch.id === effectiveChannel) || null;
	// The forum is named the way the masthead and the sidebar name it: no "#" (that is a chat room).
	$: channelName = activeChannel?.name || $_('forum_channel.this_forum');
	$: allThreads = $forumThreadsStore;
	$: postsByThread = $forumPostsByThreadStore;
	$: isLoading = $forumLoadingStore;
	$: selectedThreadId = $forumSelectedThreadIdStore;
	// In the companion panel the page beside it owns the one primary action (§2.4).
	$: inPanel = draftSurface === 'panel';

	// The store keeps one error line. A vote, solution, delete, reply or rename says its own
	// failure beside the control it came from (runAction), so the line the page shows from the
	// store is a load failure only, and it never flashes up above the article while one runs.
	let actionsInFlight = 0;
	let loadError: string | null = null;
	$: storeError = $forumErrorStore;
	$: if (actionsInFlight === 0) loadError = storeError;
	$: loadCopy = loadError ? forumActionCopy(selectedThread ? 'load-thread' : 'load-threads') : null;

	/** A failure said under the post it happened on (§7.16: where the action was, in view). */
	let postNotice: { postId: string; title: string; text: string; error: string } | null = null;
	/** A rename that failed, said in the strip under the toolbar where the rename was asked. */
	let categoryNotice: { title: string; text: string; error: string } | null = null;

	/**
	 * Runs one action. When it fails, the store's line goes back to what it held before (a load
	 * failure, or nothing) and the raw message comes back for the caller's own notice.
	 */
	async function runAction<T>(run: () => Promise<T>, succeeded: (result: T) => boolean): Promise<{ result: T; failure: string | null }> {
		const before = loadError;
		const channel = effectiveChannel;
		actionsInFlight += 1;
		try {
			const result = await run();
			let failure: string | null = null;
			if (!succeeded(result) && channel === effectiveChannel) {
				failure = get(forumErrorStore) || $_('forum_channel.server_no_confirm');
				forumErrorStore.set(before);
			}
			return { result, failure };
		} finally {
			actionsInFlight -= 1;
		}
	}

	function sayAtPost(post: ForumPost, action: ForumAction, failure: string) {
		postNotice = { postId: post.post_id, ...forumActionCopy(action), error: failure };
	}

	/** Dismissing a post's notice hands focus back to that post's actions, not to the page. */
	function dismissPostNotice(row: HTMLElement | null) {
		postNotice = null;
		row?.querySelector<HTMLElement>('button:not([disabled])')?.focus();
	}

	/** A notice for an action lands in view: the reading pane scrolls only if it would fall outside. */
	function reveal(node: HTMLElement) {
		node.scrollIntoView?.({ block: 'nearest' });
	}

	// Staff act on another member's post only above its author's rank, as the server checks, so
	// each check reads the author's roster role. Reactive so controls follow role updates.
	$: canManageForumPost = (user: User | null, authorId: number): boolean =>
		canManagePostByRank(user, authorId, $forumAuthors.get(authorId)?.highestRole);
	// Deleting also follows the owner's "Admins can act on other admins" switch, as the server does.
	$: canDeleteForumPost = (user: User | null, authorId: number): boolean =>
		canManagePostByRank(user, authorId, $forumAuthors.get(authorId)?.highestRole, $staffPeerActions.adminsOnAdmins);

	let deletingPostId: string | null = null;
	async function handleDeletePost(post: ForumPost) {
		if (deletingPostId || !effectiveChannel || !canDeleteForumPost($currentUser, post.author_user_id)) return;
		const reply = !post.is_thread_starter;
		const confirmed = await confirmAction(reply
			? { title: $_('forum_channel.delete_reply_title'), body: $_('forum_channel.delete_reply_body'), confirm: $_('forum_channel.delete_reply'), danger: true }
			: { title: $_('forum_channel.remove_thread_title'), body: $_('forum_channel.remove_thread_body'), confirm: $_('forum_channel.remove_thread'), danger: true });
		if (!confirmed || !effectiveChannel) return;
		const channel = effectiveChannel;
		if (postNotice?.postId === post.post_id) postNotice = null;
		deletingPostId = post.post_id;
		try {
			const { failure } = await runAction(() => deleteForumPost(channel, post.thread_id, post.post_id), (ok) => ok);
			if (failure) sayAtPost(post, reply ? 'delete-reply' : 'remove-thread', failure);
		} finally {
			deletingPostId = null;
		}
	}

	let activeCategory: string | null = null;
	/** What the reader picked; until then the list goes by its default. */
	let chosenSort: ForumSort | null = null;
	let searchQuery = '';
	let showNewThread = false;
	let replyComposer: ForumComposer | undefined;
	let replyDockOpen = false;
	let toolbarEl: HTMLElement | null = null;
	let listEl: HTMLElement | null = null;
	// The narrow toolbar shows only glyphs for these two; their tooltips follow what CSS hid.
	let newIconOnly = false;
	let sortIconOnly = false;

	/** Reports whether the toolbar's container query has hidden a label (CSS decides the width). */
	function watchHidden(node: HTMLElement, report: (hidden: boolean) => void) {
		let current = report;
		const check = () => current(node.getBoundingClientRect().width <= 1);
		const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(check);
		observer?.observe(node);
		check();
		return {
			update(next: (hidden: boolean) => void) {
				current = next;
			},
			destroy() {
				observer?.disconnect();
			}
		};
	}

	$: sorts = forumSorts(allThreads);
	$: sort = chosenSort && sorts.includes(chosenSort) ? chosenSort : sorts[0];
	$: sortLabel = $_(`forum.sort_${sort}`);
	$: sortItems = sorts.map((option): MenuEntry => ({
		id: `sort-${option}`,
		label: $_(`forum.sort_${option}`),
		role: 'menuitemradio',
		checked: sort === option,
		onSelect: () => chooseSort(option)
	}));
	function chooseSort(option: ForumSort) {
		chosenSort = option;
	}
	/** An older server says nothing about replies; then the list has no columns for them. */
	$: knowsReplies = allThreads.some((thread) => thread.reply_count !== undefined);
	$: account = $currentUser?.dbUserId ?? 'guest';
	$: readMarks = marksOf(account, $forumReadChanges);
	/** The marks live outside Svelte; `_changes` makes the line above run again when one is kept. */
	function marksOf(reader: number | string, _changes: number): ReadonlyMap<string, number> {
		return forumReadMarks(reader);
	}

	initObjectRefRegistry();

	$: if (allThreads.length > 0 && effectiveChannel) {
		for (const thread of allThreads) {
			registerObjectRef({
				kind: 'forum_post',
				id: thread.post_id,
				slug: slugify(thread.title),
				title: thread.title,
				channelId: effectiveChannel,
				subtitle: $forumAuthors.get(thread.author_user_id)?.username || undefined,
				updatedAt: forumMillis(thread.created_at_micros),
			});
		}
	}

	$: categories = (() => {
		const seen = new Set<string>();
		const out: string[] = [];
		for (const cat of [...getDefaultCategories(), ...customCategories]) {
			if (!seen.has(cat)) {
				seen.add(cat);
				out.push(cat);
			}
		}
		for (const t of allThreads) {
			const cat = categorizeThread(t);
			if (!seen.has(cat)) {
				seen.add(cat);
				out.push(cat);
			}
		}
		return out;
	})();

	// Categories added here and not yet used by a thread live only in this browser.
	let customCategories: string[] = [];
	let categoryEditor: { mode: 'rename'; from: string } | { mode: 'add' } | null = null;
	let categoryDraft = '';
	let categoryInput: HTMLInputElement | null = null;

	function customCategoriesKey(channelId: string): string {
		return `wabi-forum-custom-categories:${channelId}`;
	}

	function loadCustomCategories(channelId: string): string[] {
		try {
			const raw = localStorage.getItem(customCategoriesKey(channelId));
			if (!raw) return [];
			const parsed = JSON.parse(raw);
			return Array.isArray(parsed)
				? parsed.filter((c): c is string => typeof c === 'string')
				: [];
		} catch {
			return [];
		}
	}

	function saveCustomCategories() {
		if (!effectiveChannel) return;
		try {
			localStorage.setItem(
				customCategoriesKey(effectiveChannel),
				JSON.stringify(customCategories)
			);
		} catch {
			// storage unavailable
		}
	}

	async function openCategoryEditor(next: { mode: 'rename'; from: string } | { mode: 'add' }) {
		categoryEditor = next;
		categoryNotice = null;
		categoryDraft = next.mode === 'rename' ? next.from : '';
		await tick();
		categoryInput?.focus();
		categoryInput?.select();
	}

	/** Closes the strip; from its own Cancel, Esc or submit, focus goes back to the Category menu. */
	function closeCategoryEditor(returnFocus = false) {
		const wasOpen = Boolean(categoryEditor);
		categoryEditor = null;
		categoryDraft = '';
		if (returnFocus && wasOpen) void tick().then(() => toolbarEl?.querySelector<HTMLElement>('.forum-category-select')?.focus());
	}

	async function commitCategoryEditor() {
		const editor = categoryEditor;
		const name = categoryDraft.trim();
		closeCategoryEditor(true);
		if (!editor || !name) return;
		if (editor.mode === 'add') {
			if (!customCategories.includes(name)) {
				customCategories = [...customCategories, name];
				saveCustomCategories();
			}
			return;
		}
		const from = editor.from;
		if (name === from || !effectiveChannel) return;
		const channel = effectiveChannel;
		const total = allThreads.filter((t) => categorizeThread(t) === from).length;
		const { failure } = await runAction(() => renameForumCategory(channel, from, name), (ok) => ok || total === 0);
		if (channel !== effectiveChannel) return;
		const moved = failure ? total - get(forumThreadsStore).filter((t) => categorizeThread(t) === from).length : total;
		if (failure) categoryNotice = { ...forumRenameCopy(from, name, moved, total), error: failure };
		// Nothing moved: the category keeps its name here too.
		if (failure && moved <= 0) return;
		if (customCategories.includes(from)) {
			customCategories = customCategories.map((c) => (c === from ? name : c));
			saveCustomCategories();
		}
		if (activeCategory === from) activeCategory = name;
	}

	$: categorizedThreads = sortForumThreads(allThreads.filter((t) => {
		if (activeCategory && categorizeThread(t) !== activeCategory) return false;
		if (searchQuery) {
			const q = searchQuery.toLowerCase();
			if (
				!t.title.toLowerCase().includes(q) &&
				!t.body.toLowerCase().includes(q) &&
				!t.tags.some((tag) => tag.toLowerCase().includes(q))
			)
				return false;
		}
		return true;
	}), sort);
	$: showRowCategory = forumRowsShowCategory(allThreads.map(categorizeThread), Boolean(activeCategory));

	$: categoryCounts = (() => {
		const counts = new Map<string, number>();
		for (const t of allThreads) {
			const cat = categorizeThread(t);
			counts.set(cat, (counts.get(cat) || 0) + 1);
		}
		return counts;
	})();

	// The filter lists what you can find: categories in use, the ones added on this device and the
	// applied one. Unused defaults stay suggestions in the new-thread form.
	$: filterCategories = forumFilterCategories(categories, categoryCounts, customCategories, activeCategory);
	$: categoryItems = [
		{ id: 'all', label: $_('forum_channel.all_threads'), role: 'menuitemradio', checked: !activeCategory, hint: String(allThreads.length), onSelect: () => void chooseCategory(null) },
		...filterCategories.map((cat, index): MenuEntry => ({ id: `category-${index}`, label: cat, keepCase: true, role: 'menuitemradio', checked: activeCategory === cat, hint: String(categoryCounts.get(cat) || 0), onSelect: () => void chooseCategory(cat) })),
		...(canCurrentUserPost
			? [
				{ id: 'manage', type: 'separator' },
				...(activeCategory ? [{ id: 'rename', label: $_('forum_channel.rename_category_label', { values: { name: activeCategory } }), keepCase: true, icon: 'pencil', onSelect: () => void openCategoryEditor({ mode: 'rename', from: activeCategory as string }) }] : []),
				{ id: 'add', label: $_('forum_channel.add_category'), icon: 'plus', onSelect: () => void openCategoryEditor({ mode: 'add' }) },
			]
			: []),
	] as MenuEntry[];

	$: selectedThread = allThreads.find((t) => t.post_id === selectedThreadId) || null;
	$: selectedPosts = selectedThreadId ? (postsByThread.get(selectedThreadId) || []) : [];
	$: threadStarter = selectedPosts.find((p) => p.is_thread_starter) || selectedThread;
	$: threadReplies = selectedPosts.filter((p) => !p.is_thread_starter && p.post_id !== threadStarter?.post_id);
	$: starterAttachments = threadStarter
		? (threadStarter.attachments ?? extractForumAttachments(threadStarter.body))
		: [];
	$: starterText = threadStarter ? stripForumImageMarkdown(threadStarter.body) : '';
	$: solution = threadReplies.find((reply) => reply.is_solution);
	$: solutionName = solution
		? ($forumAuthors.get(solution.author_user_id)?.username ?? $_('forum_channel.member_number', { values: { id: solution.author_user_id } }))
		: '';
	// A question nobody has answered was still read; ForumJumps keeps the place once there are replies.
	$: if (threadStarter && readyThreadId === selectedThreadId && selectedPosts.length > 0 && threadReplies.length === 0) {
		markForumRead(account, threadStarter.thread_id, threadStarter.created_at_micros);
	}
	$: canCurrentUserPost = Boolean($currentUser?.dbUserId);
	$: starterCategory = threadStarter ? categorizeThread(threadStarter) : '';
	$: starterTags = threadStarter ? threadStarter.tags.filter((tag) => tag !== starterCategory) : [];
	$: starterScore = threadStarter ? forumScore(threadStarter) : 0;
	// The thread's author (or a moderator) picks its solution: the quiet button is not offered to
	// every reader on every reply, nor on the viewer's own replies (forum-wiki#8). The server still
	// lets any participant mark one (handoff); this is the page's policy.
	$: canPickSolution = Boolean(threadStarter && canCurrentUserPost && canManageForumPost($currentUser, threadStarter.author_user_id));

	$: threadStarterAuthor = threadStarter ? $forumAuthors.get(threadStarter.author_user_id) : undefined;
	$: starterName = threadStarterAuthor?.username ?? (threadStarter ? $_('forum_channel.member_number', { values: { id: threadStarter.author_user_id } }) : '');
	$: threadMenuItems = threadStarter
		? forumShareItems(
			{ kind: 'forum_post', id: threadStarter.post_id, slug: slugify(threadStarter.title), title: threadStarter.title, channelId: effectiveChannel, subtitle: threadStarterAuthor?.username },
			canDeleteForumPost($currentUser, threadStarter.author_user_id)
				? [{ id: 'remove-thread', label: $_('forum_channel.remove_thread'), icon: 'trash', danger: true, disabled: Boolean(deletingPostId), onSelect: () => void handleDeletePost(threadStarter as ForumPost) }]
				: [],
		)
		: [];
	let starterActionsEl: HTMLElement | null = null;

	// The server keeps one vote per account and says which one is the viewer's (ForumPost.my_vote).
	$: votesOffered = canVoteOnPosts($currentUser);
	let votingIds: Record<string, boolean> = {};
	$: starterVote = threadStarter?.my_vote;
	$: starterVoting = threadStarter ? Boolean(votingIds[threadStarter.post_id]) : false;
	$: starterVoteNote = threadStarter ? forumVoteSourceNote(threadStarter, $_) : '';
	$: starterUp = forumVoteState('up', starterVote, starterVoting, threadStarter?.vote_final);
	$: starterDown = forumVoteState('down', starterVote, starterVoting, threadStarter?.vote_final);
	// One primary per view (§2.4): an open reply dock owns it, so "New thread" steps back.
	$: dockOpen = replyDockOpen && Boolean(selectedThread) && !showNewThread;

	async function selectThread(thread: ForumPost) {
		if (thread.post_id !== selectedThreadId && replyComposer && !(await replyComposer.confirmDiscard())) return;
		closeCategoryEditor();
		showNewThread = false;
		// A notice belongs to the action that failed; opening another thread starts clean.
		postNotice = null;
		forumErrorStore.set(null);
		if (thread.post_id !== selectedThreadId) { readyThreadId = null; firstNewReply = null; }
		forumSelectedThreadIdStore.set(thread.post_id);
		if (effectiveChannel) {
			void loadPosts(effectiveChannel, thread.thread_id).then(() => { if ($forumSelectedThreadIdStore === thread.post_id) readyThreadId = thread.post_id; });
		}
		await tick();
		// The list folds up beside the thread, or makes way for it: the reader stays where they were.
		if (rowOf(thread.post_id)?.offsetParent) revealRow(thread.post_id);
		else if (document.activeElement === document.body) articleTitleEl?.focus({ preventScroll: true });
	}

	const rowOf = (postId: string) => listEl?.querySelector<HTMLElement>(`[data-forum-row="${CSS.escape(postId)}"]`);
	function revealRow(postId: string, focus = false) {
		const row = rowOf(postId);
		if (focus) row?.querySelector<HTMLElement>('.forum-post-row-open')?.focus({ preventScroll: true });
		row?.scrollIntoView({ block: 'nearest' });
	}

	/** From "Solved" to the reply that solved it. */
	function goToReply(postId: string) {
		const reply = readingEl?.querySelector<HTMLElement>(`[data-forum-post="${CSS.escape(postId)}"]`);
		reply?.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
		reply?.focus({ preventScroll: true });
	}

	/** Answers one point: the words selected in that post, or else how it begins. */
	function quotePost(post: ForumPost, body: HTMLElement | null) {
		const selection = window.getSelection();
		const picked = body && selection?.rangeCount && body.contains(selection.getRangeAt(0).commonAncestorContainer) ? selection.toString().trim() : '';
		const words = picked ? clip(picked, 1200) : clip(plainWords(stripForumImageMarkdown(post.body)), 280);
		const name = $forumAuthors.get(post.author_user_id)?.username ?? $_('forum_channel.member_number', { values: { id: post.author_user_id } });
		void replyComposer?.quote(forumQuote(name, words || '…'));
	}
	let starterBodyEl: HTMLElement | null = null;
	let articleTitleEl: HTMLElement | null = null;
	/** The thread whose posts have been asked for since it was opened: only then is it known what is new. */
	let readyThreadId: string | null = null;
	let firstNewReply: string | null = null;
	let readingEl: HTMLElement | null = null;
	let readingPaneEl: HTMLElement | null = null;

	function retryThread() {
		forumErrorStore.set(null);
		if (effectiveChannel && selectedThread) loadPosts(effectiveChannel, selectedThread.thread_id);
	}

	let loadedChannel: string | undefined;
	$: if (effectiveChannel && effectiveChannel !== loadedChannel) {
		loadedChannel = effectiveChannel;
		customCategories = loadCustomCategories(effectiveChannel);
		loadThreads(effectiveChannel);
		closeCategoryEditor();
		activeCategory = null;
		postNotice = null;
		categoryNotice = null;
	}

	$: if (draftSurface === 'glance' && previewPostId && allThreads.length) {
		const hit = allThreads.find(thread => thread.post_id === previewPostId || thread.thread_id === previewPostId);
		if (hit && selectedThreadId !== hit.post_id) void tick().then(() => { if (previewPostId === hit.post_id || previewPostId === hit.thread_id) void selectThread(hit); });
	}

	// C2: deep-link handoff after threads load — peek first, take only on hit
	$: if ((draftSurface === 'center' || draftSurface === 'project') && effectiveChannel && allThreads.length > 0) {
		const pending = $pendingNav;
		if (
			pending?.kind === 'forum_post' &&
			(!pending.channelId || pending.channelId === effectiveChannel)
		) {
			const hit =
				allThreads.find((t) => t.post_id === pending.postId) ||
				allThreads.find((t) => t.thread_id === pending.postId);
			if (hit) {
				takePendingNav('forum_post', effectiveChannel);
				// Let the loaded thread list settle before changing the selection.
				// Otherwise legacy reactive ordering can highlight the row while
				// leaving the reading pane on its previous empty state.
				const targetChannel = effectiveChannel;
				void tick().then(() => {
					if (effectiveChannel === targetChannel) void selectThread(hit);
				});
			}
		}
	}

	async function handleNewThread() {
		if (showNewThread || (replyComposer && !(await replyComposer.confirmDiscard()))) return;
		closeCategoryEditor();
		showNewThread = true;
	}

	/** The back crumb: leave the thread (or the new-thread form, whose draft is kept) for the list. */
	async function returnToThreads() {
		if (showNewThread) {
			showNewThread = false;
			forumErrorStore.set(null);
			return;
		}
		if (replyComposer && !(await replyComposer.confirmDiscard())) return;
		postNotice = null;
		const from = selectedThreadId;
		forumSelectedThreadIdStore.set(null);
		await tick();
		if (from) revealRow(from, true);
	}

	function handleCancelNewThread() {
		showNewThread = false;
		// The form's own error said what failed; it does not follow the reader back to the list.
		forumErrorStore.set(null);
	}

	async function handleCreateNewThread(body: string, title?: string, category?: string): Promise<true | string | false> {
		if (!effectiveChannel) return false;
		const submittingChannel = effectiveChannel;
		// The form says its own failure (the server's reason); the store's line is not repeated anywhere else.
		const { result: post, failure } = await runAction(() => createThread(submittingChannel, body, title, undefined, category || undefined), (done) => Boolean(done));
		if (post && submittingChannel === effectiveChannel) {
			showNewThread = false;
			if (category) activeCategory = category;
			void selectThread(post);
		}
		return post ? true : (failure ?? false);
	}

	async function handleReply(body: string): Promise<true | string | false> {
		if (!effectiveChannel || !selectedThreadId) return false;
		const channel = effectiveChannel;
		const threadId = selectedThreadId;
		// The reply dock says its own failure (the server's reason), beside the draft; no second notice above the article.
		const { result, failure } = await runAction(() => createPost(channel, threadId, body), (done) => Boolean(done));
		return result ? true : (failure ?? false);
	}

	async function handleVote(post: ForumPost, direction: 'up' | 'down') {
		if (!votesOffered || !effectiveChannel || !canCurrentUserPost || forumVoteState(direction, post.my_vote, Boolean(votingIds[post.post_id]), post.vote_final).locked) return;
		const channel = effectiveChannel;
		if (postNotice?.postId === post.post_id) postNotice = null;
		votingIds = { ...votingIds, [post.post_id]: true };
		try {
			const { result, failure } = await runAction(() => votePost(channel, post.thread_id, post.post_id, direction), (done) => Boolean(done));
			if (!result && failure) sayAtPost(post, 'vote', failure);
		} finally {
			const { [post.post_id]: _done, ...rest } = votingIds;
			votingIds = rest;
		}
	}

	let markingId: string | null = null;
	async function handleMarkSolution(post: ForumPost) {
		if (!effectiveChannel || markingId) return;
		const channel = effectiveChannel;
		if (postNotice?.postId === post.post_id) postNotice = null;
		markingId = post.post_id;
		try {
			const { failure } = await runAction(() => markSolution(channel, post.thread_id, post.post_id), (done) => Boolean(done));
			if (failure) sayAtPost(post, 'solution', failure);
		} finally {
			markingId = null;
		}
	}

	async function chooseCategory(cat: string | null) {
		if (cat === activeCategory) return;
		if (replyComposer && !(await replyComposer.confirmDiscard())) return;
		closeCategoryEditor();
		postNotice = null;
		forumSelectedThreadIdStore.set(null);
		activeCategory = cat;
	}

	function clearFilters() {
		void chooseCategory(null);
		searchQuery = '';
	}

	function retryLoad() {
		forumErrorStore.set(null);
		if (effectiveChannel) loadThreads(effectiveChannel);
	}

	function avatarInitial(name: string): string {
		return (name.trim().charAt(0) || '?').toUpperCase();
	}

	function fullDate(micros: number): string {
		try {
			return new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'short' }).format(new Date(forumMillis(micros)));
		} catch {
			return '';
		}
	}

	// What others write appears by itself; never during the reader's own action, not in a glance.
	let live: RoomWatch | undefined;
	onMount(() => {
		if (draftSurface === 'glance') return;
		live = watchRoom({
			kind: 'forum',
			channelId: () => effectiveChannel,
			busy: () => actionsInFlight > 0 || get(forumLoadingStore),
			look: async () => !effectiveChannel || refresh(effectiveChannel)
		});
		return () => live?.stop();
	});
	$: if (actionsInFlight === 0 && !isLoading) live?.settled();

	onDestroy(() => {
		forumWorkspace.dispose();
	});
</script>

<div
	class="forum-channel"
	class:in-panel={inPanel}
	class:is-reading={Boolean(selectedThread) && !showNewThread}
	class:is-composing={showNewThread}
	class:has-dock={Boolean(selectedThread) && !showNewThread && canCurrentUserPost}
>
	<div class="forum-toolbar" bind:this={toolbarEl}>
		{#if selectedThread || showNewThread}
			{#if $isMobile}<span hidden use:closeOnBack={() => void returnToThreads()}></span>{/if}
			<button type="button" class="w-btn w-btn--quiet forum-back" on:click={() => void returnToThreads()}>
				<Icon name="chevLeft" size={16} />
				{$_('forum_channel.threads')}
			</button>
		{/if}
		<div class="forum-filters">
			<Menu
				class={`w-select forum-category-select${activeCategory ? ' w-select--applied' : ''}`}
				label={$_('forum_channel.category')}
				heading={$_('forum_channel.category')}
				triggerLabel={$_('forum_channel.category_trigger', { values: { name: activeCategory ?? $_('forum_channel.all_threads') } })}
				items={categoryItems}
			>
				<span class="w-select__label">{$_('forum.category')}</span>
				<span class="w-select__value">{activeCategory ?? $_('forum_channel.all_short')}</span>
				<Icon name="chevDown" size={16} />
			</Menu>
			<!-- Sort stays at every width: under 36em of forum it folds to its glyph, named by the tooltip. -->
			<Tooltip text={$_('forum_channel.sort_trigger', { values: { label: sortLabel } })} disabled={!sortIconOnly}>
				<Menu class="w-select forum-sort" label={$_('forum_channel.sort_threads')} heading={$_('forum_channel.sort_threads')} triggerLabel={$_('forum_channel.sort_trigger', { values: { label: sortLabel } })} items={sortItems}>
					<Icon name="chevUpDown" size={16} class="forum-sort-glyph" />
					<span class="w-select__label">{$_('forum.sort')}</span>
					<span class="w-select__value" use:watchHidden={(hidden) => (sortIconOnly = hidden)}>{sortLabel}</span>
					<Icon name="chevDown" size={16} class="forum-select-chev" />
				</Menu>
			</Tooltip>
			<label class="w-field w-field--chrome forum-search">
				<Icon name="search" size={16} />
				<input type="search" bind:value={searchQuery} placeholder={$_('forum.search_placeholder')} aria-label={$_('forum.search_in_channel', { values: { channel: channelName } })} />
			</label>
		</div>
		{#if canCurrentUserPost && !showNewThread}
			<Tooltip text={$_('forum_channel.new_thread')} disabled={!newIconOnly}>
				<button
					type="button"
					class="w-btn forum-new"
					class:w-btn--primary={!inPanel && !dockOpen}
					class:w-btn--quiet={inPanel}
					on:click={() => void handleNewThread()}
				>
					<Icon name="plus" size={16} />
					<span class="forum-new-label" use:watchHidden={(hidden) => (newIconOnly = hidden)}>{$_('forum.new_thread')}</span>
				</button>
			</Tooltip>
		{/if}
		<LoadLine class="forum-loadline" active={isLoading} label={$_('forum_channel.loading_threads')} />
	</div>

	{#if categoryEditor}
		<form class="forum-category-editor" on:submit|preventDefault={() => void commitCategoryEditor()}>
			<label class="forum-category-editor-label" for="forum-category-editor-{draftSurface}">
				{categoryEditor.mode === 'rename' ? $_('forum_channel.rename_category', { values: { name: categoryEditor.from } }) : $_('forum_channel.new_category')}
			</label>
			<input
				id="forum-category-editor-{draftSurface}"
				class="w-field w-field--chrome"
				bind:this={categoryInput}
				bind:value={categoryDraft}
				placeholder={$_('forum.category_name_placeholder')}
				on:keydown={(e) => { if (e.key === 'Escape') { e.preventDefault(); closeCategoryEditor(true); } }}
			/>
			<button type="submit" class="w-btn w-btn--sm" disabled={!categoryDraft.trim()}>{categoryEditor.mode === 'rename' ? $_('forum_channel.rename_btn') : $_('forum_channel.add_btn')}</button>
			<button type="button" class="w-btn w-btn--sm w-btn--quiet" on:click={() => closeCategoryEditor(true)}>{$_('common.cancel')}</button>
			<span class="forum-category-editor-hint">
				{categoryEditor.mode === 'rename' ? $_('forum_channel.category_moves_hint') : $_('forum_channel.category_device_hint')}
			</span>
		</form>
	{:else if categoryNotice}
		<!-- A rename that failed is said in the strip where it was asked, at every width. -->
		<div class="forum-category-notice">
			<Notice title={categoryNotice.title} text={categoryNotice.text} error={categoryNotice.error} ondismiss={() => { categoryNotice = null; void tick().then(() => toolbarEl?.querySelector<HTMLElement>('.forum-category-select')?.focus()); }} />
		</div>
	{/if}

	<div class="forum-panes">
		{#if isLoading && allThreads.length === 0}
			<div class="forum-post-list">
				<Skeleton class="forum-skeleton" variant="text" rows={3} label={$_('forum_channel.loading_threads')} />
			</div>
		{:else if loadCopy && allThreads.length === 0 && !showNewThread}
			<div class="forum-post-list">
				<div class="forum-notice">
					<Notice title={forumActionCopy('load-threads').title} text={forumActionCopy('load-threads').text} error={loadError} onretry={retryLoad} />
				</div>
			</div>
		{:else}
			<section class="forum-post-list" aria-labelledby="forum-list-head-{draftSurface}" bind:this={listEl}>
				<div class="forum-list-top">
					<h2 class="forum-list-head" id="forum-list-head-{draftSurface}">
						<span class="w-kicker">{activeCategory ?? $_('forum_channel.threads')}</span>
						<span class="w-count">{categorizedThreads.length}</span>
					</h2>
					{#if knowsReplies && categorizedThreads.length > 0}
						<!-- Heads for the two columns of a wide list; each row says the same in words. -->
						<span class="forum-list-col" aria-hidden="true">{$_('forum.column_replies')}</span>
						<span class="forum-list-col" aria-hidden="true">{$_('forum.column_latest')}</span>
					{/if}
				</div>
				{#if loadCopy && !selectedThread && !showNewThread}
					<!-- A reload that failed while threads are listed is said above the list it refreshes. -->
					<div class="forum-notice">
						<Notice title={loadCopy.title} text={loadCopy.text} error={loadError} onretry={retryLoad} ondismiss={() => forumErrorStore.set(null)} />
					</div>
				{/if}
				{#if allThreads.length === 0}
					<EmptyState
						class="forum-empty"
						icon="forum"
						as="p"
						title={$_('forum_channel.no_threads_in', { values: { channel: channelName } })}
						text={$_('forum_channel.longer_text')}
					/>
				{:else if categorizedThreads.length === 0}
					<EmptyState class="forum-empty" icon="search" as="p" title={$_('forum.empty_match_title')} text={$_('forum.empty_match_text')} />
					<div class="forum-empty-actions">
						<button type="button" class="w-btn w-btn--sm" on:click={clearFilters}>{$_('forum.clear_filters')}</button>
					</div>
				{:else}
					<ul class="forum-post-rows">
						{#each categorizedThreads as thread (thread.post_id)}
							<li>
								<ForumPostRow
									{thread}
									active={thread.post_id === selectedThreadId}
									showCategory={showRowCategory}
									sortedByVotes={sort === 'top'}
									read={readMarks.has(thread.thread_id)}
									fresh={forumHasNewReplies(thread, readMarks.get(thread.thread_id), $currentUser?.dbUserId)}
									onClick={() => void selectThread(thread)}
									channelId={effectiveChannel}
								/>
							</li>
						{/each}
					</ul>
				{/if}
			</section>

			<div class="forum-reading-pane" bind:this={readingPaneEl}>
				{#if showNewThread}
					<div class="forum-reading-content">
						{#key `${effectiveChannel}:new`}
						<ForumComposer
							{draftSurface}
							showTitle={true}
							categoryOptions={categories}
							initialCategory={activeCategory ?? ''}
							channelId={effectiveChannel}
							placeholder={$_('forum.reply_start_placeholder')}
							onSubmit={handleCreateNewThread}
							onCancel={handleCancelNewThread}
						/>
						{/key}
					</div>
				{:else if selectedThread}
					<div class="forum-reading-content" bind:this={readingEl}>
						{#if loadCopy}
							<!-- Opening a thread starts at the top, so its load failure is in view here. -->
							<div class="forum-notice forum-notice--inline">
								<Notice title={loadCopy.title} text={loadCopy.text} error={loadError} onretry={retryThread} ondismiss={() => forumErrorStore.set(null)} />
							</div>
						{/if}
						{#if threadStarter}
							<article class="forum-article" data-forum-post={threadStarter.post_id} aria-labelledby="forum-article-title-{draftSurface}">
								<header class="forum-article-head">
									<div class="forum-article-top">
										<p class="forum-article-kicker">
											<span class="w-kicker">{starterCategory}</span>
											{#each starterTags as tag}<span class="w-tag">{tag}</span>{/each}
											{#if solution}
												<span class="forum-solved"><Icon name="checkCircle" size={14} />{$_('forum.solved')}</span>
											{/if}
										</p>
										<!-- Beside the list there is no back crumb: this gives the list the whole forum again. -->
										<Tooltip text={$_('forum.close_thread')}>
											<button type="button" class="w-ibtn forum-close" aria-label={$_('forum.close_thread')} on:click={() => void returnToThreads()}><Icon name="x" /></button>
										</Tooltip>
									</div>
									<h1 class="forum-article-title" id="forum-article-title-{draftSurface}" tabindex="-1" bind:this={articleTitleEl}>{threadStarter.title}</h1>
									<p class="forum-byline" style={$inkFor(threadStarterAuthor?.color || threadStarterAuthor?.roleColor)}>
										<span class="forum-av forum-av--24" aria-hidden="true">
											{#if threadStarterAuthor?.profilePicture}<ProfileMedia src={mediaUrl(threadStarterAuthor.profilePicture)} alt="" />{:else}{avatarInitial(starterName)}{/if}
										</span>
										<span class="forum-byline-name" title={threadStarterAuthor ? undefined : $_('forum_channel.author_not_in_directory')}>{starterName}</span>
										<span class="forum-byline-sep" aria-hidden="true">·</span>
										<time class="forum-byline-time" datetime={new Date(forumMillis(threadStarter.created_at_micros)).toISOString()} title={fullDate(threadStarter.created_at_micros)}>{formatForumTime(threadStarter.created_at_micros)}</time>
										<span class="forum-byline-sep" aria-hidden="true">·</span>
										<span class="forum-byline-version">{forumVersionNote(threadStarter, formatForumTime)}</span>
									</p>
								</header>
								<div class="forum-article-body" bind:this={starterBodyEl}><ForumBody text={starterText} /></div>
								{#if starterAttachments.length > 0}
									<div class="forum-files-gallery" class:has-more={starterAttachments.length > 4}>
										{#each starterAttachments.slice(0, 4) as attachment, index}
											<div class="forum-gallery-file-item" class:last-item={index === 3 && starterAttachments.length > 4}>
												<a href={resolveForumFileUrl(attachment.url)} target="_blank" rel="noopener noreferrer" title={attachment.name}>
													<img
														src={resolveForumFileUrl(attachment.url)}
														alt={attachment.name}
														class="forum-gallery-file-image"
														loading="lazy"
														decoding="async"
													/>
												</a>
												{#if index === 3 && starterAttachments.length > 4}
													<div class="forum-more-overlay">
														<span class="forum-more-count">+{starterAttachments.length - 4}</span>
													</div>
												{/if}
											</div>
										{/each}
									</div>
									{#if starterAttachments.length > 4}
										<div class="forum-file-card-list">
											{#each starterAttachments.slice(4) as attachment}
												<a class="forum-file-card" href={resolveForumFileUrl(attachment.url)} target="_blank" rel="noopener noreferrer">
													<Icon name="file" size={18} />
													<span class="forum-file-card-name">{attachment.name}</span>
													{#if attachment.size}<span class="forum-file-card-size">{formatForumFileSize(attachment.size)}</span>{/if}
												</a>
											{/each}
										</div>
									{/if}
								{/if}
								{#if solution && solution !== threadReplies[0]}
									<!-- The answer stands further down: say it here, one press away. -->
									<button type="button" class="forum-answer" on:click={() => solution && goToReply(solution.post_id)}>
										<span class="forum-solved"><Icon name="checkCircle" size={14} />{$_('forum.solved_by', { values: { name: solutionName } })}</span>
										<span class="forum-answer-words">{clip(plainWords(stripForumImageMarkdown(solution.body)), 180)}</span>
										<span class="forum-answer-go">{$_('forum.go_to_solution')}<Icon name="chevDown" size={14} /></span>
									</button>
								{/if}
								<div class="forum-actions" bind:this={starterActionsEl}>
									{#if votesOffered}
										<div class="forum-vote" role="group" aria-label={$_('forum.votes_label')} aria-busy={starterVoting}>
											<button
												type="button"
												class="forum-vote-btn"
												aria-pressed={starterUp.pressed}
												aria-label={forumVoteLabel('up', starterScore)}
												aria-disabled={starterUp.locked ? 'true' : undefined}
												aria-describedby={starterVote ? `forum-vote-note-${draftSurface}` : undefined}
												disabled={!canCurrentUserPost}
												on:click={() => threadStarter && void handleVote(threadStarter, 'up')}
											><Icon name="chevUp" size={16} /></button>
											<span class="forum-vote-score" aria-hidden="true">{starterScore}</span>
											<button
												type="button"
												class="forum-vote-btn"
												aria-pressed={starterDown.pressed}
												aria-label={forumVoteLabel('down', starterScore)}
												aria-disabled={starterDown.locked ? 'true' : undefined}
												aria-describedby={starterVote ? `forum-vote-note-${draftSurface}` : undefined}
												disabled={!canCurrentUserPost}
												on:click={() => threadStarter && void handleVote(threadStarter, 'down')}
											><Icon name="chevDown" size={16} /></button>
											{#if starterVote && !threadStarter.vote_final}<span id="forum-vote-note-{draftSurface}" hidden>{$_('forum.vote_locked')}</span>{/if}
										</div>
									{:else}
										<p class="forum-score">{$_('forum.score', { values: { count: starterScore } })}</p>
									{/if}
									{#if canCurrentUserPost}
										<button type="button" class="w-btn w-btn--quiet forum-quote" on:mousedown|preventDefault on:click={() => threadStarter && quotePost(threadStarter, starterBodyEl)}>
											<Icon name="quote" size={14} />
											{$_('forum.quote')}
										</button>
									{/if}
									<Menu class="w-ibtn forum-more" label={$_('forum_channel.thread_actions')} triggerLabel={$_('forum_channel.thread_actions')} align="end" items={threadMenuItems}>
										<Icon name="more" />
									</Menu>
								</div>
								{#if starterVoteNote}<p class="forum-vote-source">{starterVoteNote}</p>{/if}
								{#if postNotice && postNotice.postId === threadStarter.post_id}
									<div class="forum-post-notice" use:reveal>
										<Notice title={postNotice.title} text={postNotice.text} error={postNotice.error} ondismiss={() => dismissPostNotice(starterActionsEl)} />
									</div>
								{/if}
							</article>
						{/if}

						{#if threadReplies.length > 0}
							<section class="forum-replies" aria-labelledby="forum-replies-head-{draftSurface}">
								<h2 class="forum-replies-head" id="forum-replies-head-{draftSurface}">
									<span class="w-kicker">{threadReplies.length} {threadReplies.length === 1 ? $_('forum_channel.reply_singular') : $_('forum_channel.reply_plural')}</span>
								</h2>
								{#each threadReplies as reply (reply.post_id)}
									{#if reply.post_id === firstNewReply}<p class="forum-new-line"><span class="w-kicker">{$_('forum.new_line')}</span></p>{/if}
									<ForumReply
										{reply}
										{draftSurface}
										isSolution={reply.is_solution}
										byAuthor={reply.author_user_id === threadStarter?.author_user_id}
										onQuote={canCurrentUserPost ? (body) => quotePost(reply, body) : null}
										voting={Boolean(votingIds[reply.post_id])}
										canVote={canCurrentUserPost}
										{votesOffered}
										canMarkSolution={forumCanMarkSolution(canPickSolution, $currentUser?.dbUserId, reply.author_user_id)}
										marking={markingId === reply.post_id}
										notice={postNotice && postNotice.postId === reply.post_id ? postNotice : null}
										onDismissNotice={dismissPostNotice}
										onVote={(direction) => void handleVote(reply, direction)}
										onMarkSolution={() => void handleMarkSolution(reply)}
										onDelete={() => void handleDeletePost(reply)}
										deleting={deletingPostId === reply.post_id}
										channelId={effectiveChannel}
									/>
								{/each}
							</section>
						{/if}
					</div>

					{#if threadReplies.length > 0 && threadStarter && readingEl && readyThreadId === selectedThreadId}
						{#key selectedThreadId}
							<ForumJumps
								scroller={readingEl}
								threadId={threadStarter.thread_id}
								starter={threadStarter}
								replies={threadReplies}
								me={$currentUser?.dbUserId}
								bind:firstNew={firstNewReply}
								onEnd={canCurrentUserPost ? () => readingPaneEl?.querySelector<HTMLElement>('.forum-reply-open')?.click() : null}
							/>
						{/key}
					{/if}

					{#if canCurrentUserPost}
						{#key `${effectiveChannel}:${selectedThreadId}`}
						<ForumComposer
							{draftSurface}
							draftKey={`reply:${selectedThreadId}`}
							bind:this={replyComposer}
							replyTo={starterName}
							placeholder={$_('forum.write_reply_placeholder')}
							channelId={effectiveChannel}
							onSubmit={handleReply}
							onExpandedChange={(open) => (replyDockOpen = open)}
						/>
						{/key}
					{/if}
				{/if}
			</div>
		{/if}
	</div>
</div>
