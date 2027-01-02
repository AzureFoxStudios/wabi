<script lang="ts">
	import { thing } from '$lib/context-menu/thing';
	import { pictureThing, uploadThing } from '$lib/context-menu/pictureThing';
	import { _ } from '$lib/i18n';
	import ProfileMedia from './ProfileMedia.svelte';
	import { mediaUrl } from '$lib/mediaUrl';
	import ForumBody from './ForumBody.svelte';
	import { forumAuthors, canManageForumPost as canManagePostByRank } from '$lib/forumIdentity';
	import { canVoteOnPosts } from '$lib/messagePermissions';
	import { staffPeerActions } from '$lib/staffPeerActions';
	import type { User } from '$lib/socket-types';
	import { onDestroy, onMount, tick } from 'svelte';
	import { phoneHere } from '$lib/windowing/phoneHere';
	import { closeOnBack } from '$lib/actions/closeOnBack';
	import { get } from 'svelte/store';
	import { currentChannel, channels, currentUser } from '$lib/socket';
	import { createForumWorkspace, type ForumPost } from '$lib/forumStore';
	import { watchRoom, type RoomWatch } from '$lib/roomChanges';
	import { inkFor } from '$lib/theme/identity';
	import { confirmAction } from '$lib/confirm';
	import { clip, plainWords } from '$lib/forumPreview';
	import { markedWords } from './message/spoilerClick';
	import { forumReadChanges, forumReadMarks, markForumRead } from '$lib/forumRead';
	import {
		forumActionCopy,
		forumCanMarkSolution,
		forumHasNewReplies,
		forumMillis,
		forumQuote,
		forumRenameCopy,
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
	import { watchArrivals } from '$lib/arrivals';
	import { toast } from '$lib/toast';
	import { refActions, refEntry } from '$lib/context-menu/refThing';
	import { openedThing, type Thing } from '$lib/context-menu/openThing';
	import ThingDots from '$lib/context-menu/ThingDots.svelte';
	import { SUGGESTED_LABELS, countLabels, hasLabels, labelsAsSaved, labelsOf, sameLabel, uniqueLabels, type ForumLabel } from '$lib/forumLabels';
	import { canGiveAward, type ForumAward } from '$lib/forumExtras';
	import type { MenuEntry } from './context-menu/ContextMenu.svelte';
	import Icon from './ui/Icon.svelte';
	import Menu from './ui/Menu.svelte';
	import Notice from './ui/Notice.svelte';
	import Skeleton from './ui/Skeleton.svelte';
	import LoadLine from './ui/LoadLine.svelte';
	import EmptyState from './ui/EmptyState.svelte';
	import Tooltip from './ui/Tooltip.svelte';
	const forumWorkspace = createForumWorkspace();
	const { forumThreadsStore, forumThreadsLoadedStore, forumPostsByThreadStore, forumLoadingStore, forumErrorStore, forumSelectedThreadIdStore, loadThreads, loadPosts, refresh, findSent, createThread, createPost, votePost, markSolution, renameForumLabel, updateForumPost, deleteForumPost, formatForumTime, forumExtrasStore, loadExtras, saveLabels, giveAward, takeOffAward, extractForumAttachments, resolveForumFileUrl, stripForumImageMarkdown, formatForumFileSize } = forumWorkspace;

	import ForumPostRow from './ForumPostRow.svelte';
	import ForumReply from './ForumReply.svelte';
	import ForumJumps from './ForumJumps.svelte';
	import ForumComposer from './ForumComposer.svelte';
	import UnfinishedLine from './ui/UnfinishedLine.svelte';
	import { forumDrafts, sentAsIs, type ForumTry } from '$lib/forumDraftState';
	import { draftsElsewhere } from '$lib/draftShelf';
	import AiSeenLine from './chat/AiSeenLine.svelte';
	import { expectInThread } from '$lib/aiSeenLive';
	import type { AiNote } from '$lib/aiSeen';
	import ForumLabelBar from './ForumLabelBar.svelte';
	import ForumLabelPicker from './ForumLabelPicker.svelte';
	import ForumLabelTags from './ForumLabelTags.svelte';
	import ForumBrowse from './ForumBrowse.svelte';
	import ForumAwards from './ForumAwards.svelte';
	import ForumScore from './ForumScore.svelte';
	import { initObjectRefRegistry, registerObjectRef, slugify } from '$lib/objectRefRegistry';
	import { pendingNav, takePendingNav } from '$lib/pendingNav';

	const isMobile = phoneHere();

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
			if (!failure) return;
			// Removed from the list: there is no open post to say it at.
			if (post.thread_id === selectedThreadId && !browsing && !showNewThread) sayAtPost(post, reply ? 'delete-reply' : 'remove-thread', failure);
			else { const { title, text } = forumActionCopy('remove-thread'); toast(`${title}. ${text}`, { tone: 'error' }); }
		} finally {
			deletingPostId = null;
		}
	}

	/** The labels the list is narrowed to; a thread has to carry all of them. */
	let chosenLabels: string[] = [];
	/** "Browse topics" takes the place of the list and the reading pane. */
	let browsing = false;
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
	let browseIconOnly = false;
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

	$: extras = $forumExtrasStore;
	$: forumLabels = countLabels(extras?.labels ?? [], allThreads);
	// A forum whose staff set labels offers those and what threads carry; another one a few to begin with.
	$: labelOptions = uniqueLabels([...forumLabels.map((label) => label.name), ...(extras?.labels.length ? [] : SUGGESTED_LABELS)]);

	/** The open thread's labels, while they are being changed in the strip under the toolbar. */
	let labelDraft: { thread: ForumPost; labels: string[]; pending: string } | null = null;
	let labelError = '';
	let savingLabels = false;

	function editLabels(thread: ForumPost) {
		labelDraft = { thread, labels: labelsOf(thread), pending: '' };
		labelError = '';
	}

	/** Focus goes back to the thread's actions, where the strip was asked for. */
	function closeLabels(returnFocus = false) {
		const wasOpen = Boolean(labelDraft);
		labelDraft = null;
		labelError = '';
		if (returnFocus && wasOpen) void tick().then(() => starterActionsEl?.querySelector<HTMLElement>('.forum-more')?.focus());
	}

	function closeLabelsOnEscape(node: HTMLFormElement) {
		const press = (e: KeyboardEvent) => {
			if (e.key !== 'Escape') return;
			e.preventDefault();
			closeLabels(true);
		};
		node.addEventListener('keydown', press);
		return { destroy: () => node.removeEventListener('keydown', press) };
	}

	async function commitLabels() {
		if (!labelDraft || !effectiveChannel || savingLabels) return;
		const { thread, labels, pending } = labelDraft;
		const channel = effectiveChannel;
		savingLabels = true;
		try {
			const { failure } = await runAction(() => updateForumPost(channel, thread.thread_id, thread.post_id, labelsAsSaved([...labels, pending])), (done) => Boolean(done));
			if (failure) labelError = failure;
			else closeLabels(true);
		} finally {
			savingLabels = false;
		}
	}

	/** The staff's list from "Browse topics". A label with a new name takes it on its threads first. */
	async function handleSaveLabels(labels: ForumLabel[], renamed: { from: string; to: string }[]): Promise<{ title: string; text: string; error: string } | null> {
		const channel = effectiveChannel;
		if (!channel) return null;
		const carry = (name: string) => get(forumThreadsStore).filter((thread) => labelsOf(thread).some((label) => sameLabel(label, name))).length;
		for (const { from, to } of renamed) {
			const total = carry(from);
			const { failure } = await runAction(() => renameForumLabel(channel, from, to), (ok) => ok || total === 0);
			if (channel !== effectiveChannel) return null;
			if (failure) return { ...forumRenameCopy(from, to, total - carry(from), total), error: failure };
			chosenLabels = chosenLabels.map((name) => (sameLabel(name, from) ? to : name));
		}
		const { failure } = await runAction(() => saveLabels(channel, labels), (ok) => ok);
		return failure ? { title: $_('forum_labels.not_saved'), text: $_('forum_labels.not_saved_text'), error: failure } : null;
	}

	async function toggleBrowse() {
		if (!browsing && replyComposer && !replyComposer.mayLeave()) return;
		closeLabels();
		showNewThread = false;
		browsing = !browsing;
	}

	const awardsOn = (awards: ForumAward[] | undefined, postId: string) => (awards ?? []).filter((award) => award.postId === postId);

	async function handleGiveAward(post: ForumPost, why: string): Promise<string | null> {
		const channel = effectiveChannel;
		if (!channel) return null;
		return (await runAction(() => giveAward(channel, post.thread_id, post.post_id, why), (ok) => ok)).failure;
	}

	async function handleTakeOffAward(award: ForumAward): Promise<string | null> {
		const channel = effectiveChannel;
		if (!channel) return null;
		return (await runAction(() => takeOffAward(channel, award.id), (ok) => ok)).failure;
	}
	let givingAward = false;

	$: listedThreads = sortForumThreads(allThreads.filter((t) => {
		if (!hasLabels(t, chosenLabels)) return false;
		if (searchQuery) {
			const q = searchQuery.toLowerCase();
			if (
				!t.title.toLowerCase().includes(q) &&
				!t.body.toLowerCase().includes(q) &&
				!labelsOf(t).some((label) => label.toLowerCase().includes(q))
			)
				return false;
		}
		return true;
	}), sort);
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
	// What comes in while the list or the thread is open slides in; what was there when it opened does not.
	const threadArrivals = watchArrivals();
	const replyArrivals = watchArrivals();
	$: listedIds = allThreads.filter((thread) => thread.channel_id === effectiveChannel).map((thread) => thread.post_id);
	$: newThreads = threadArrivals(effectiveChannel ?? '', listedIds.length ? listedIds : null);
	$: newReplies = replyArrivals(`${effectiveChannel}:${selectedThreadId}`, selectedPosts.length ? threadReplies.map((reply) => reply.post_id) : null);
	$: canCurrentUserPost = Boolean($currentUser?.dbUserId);
	$: starterLabels = threadStarter ? labelsOf(threadStarter) : [];
	$: starterScore = threadStarter ? forumScore(threadStarter) : 0;
	// The thread's author (or a moderator) picks its solution: the quiet button is not offered to
	// every reader on every reply, nor on the viewer's own replies (forum-wiki#8). The server still
	// lets any participant mark one (handoff); this is the page's policy.
	$: canPickSolution = Boolean(threadStarter && canCurrentUserPost && canManageForumPost($currentUser, threadStarter.author_user_id));

	$: threadStarterAuthor = threadStarter ? $forumAuthors.get(threadStarter.author_user_id) : undefined;
	$: starterName = threadStarterAuthor?.username ?? (threadStarter ? $_('forum_channel.member_number', { values: { id: threadStarter.author_user_id } }) : '');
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
	$: dockOpen = replyDockOpen && Boolean(selectedThread) && !showNewThread && !browsing;

	/** The menu of a thread in the list and under "Browse topics". */
	const threadThing = (thread: ForumPost, room = effectiveChannel, authors = $forumAuthors, canPost = canCurrentUserPost, user = $currentUser, canManage = canManageForumPost, canDelete = canDeleteForumPost): Thing => ({
		kind: 'thread',
		title: thread.title,
		actions: () => {
			const record = {
				kind: 'forum_post' as const, id: thread.post_id, slug: slugify(thread.title), title: thread.title,
				channelId: room, subtitle: authors.get(thread.author_user_id)?.username
			};
			return {
				...refActions(record),
				open: () => selectThread(thread),
				own: [
					...(canPost && canManage(user, thread.author_user_id)
						? [{ id: 'labels', label: $_('forum_labels.change'), icon: 'pencil', onSelect: () => void changeLabels(thread) } satisfies MenuEntry]
						: []),
					refEntry(record)
				],
				remove: canDelete(user, thread.author_user_id)
					? { label: $_('forum_channel.remove_thread'), asks: 'itself', run: () => handleDeletePost(thread) }
					: undefined
			};
		}
	});

	/** The labels are changed on the open thread. */
	async function changeLabels(thread: ForumPost) {
		if (thread.post_id !== selectedThreadId || showNewThread || browsing) await selectThread(thread);
		if (selectedThreadId === thread.post_id) editLabels(thread);
	}

	async function selectThread(thread: ForumPost) {
		if (thread.post_id !== selectedThreadId && replyComposer && !replyComposer.mayLeave()) return;
		closeLabels();
		showNewThread = false;
		browsing = false;
		givingAward = false;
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
		// What was pressed may be gone with the list or "Browse topics": then the thread's title has the focus.
		if (document.activeElement === document.body) articleTitleEl?.focus({ preventScroll: true });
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
		const picked = body ? markedWords(body) : '';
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
		void loadThreads(effectiveChannel);
		void loadExtras(effectiveChannel);
		closeLabels();
		chosenLabels = [];
		browsing = false;
		postNotice = null;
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
		if (showNewThread || (replyComposer && !replyComposer.mayLeave())) return;
		closeLabels();
		browsing = false;
		showNewThread = true;
	}

	/** The back crumb: leave the thread (or the new-thread form, whose draft is kept) for the list. */
	async function returnToThreads() {
		if (browsing) {
			browsing = false;
			return;
		}
		if (showNewThread) {
			showNewThread = false;
			forumErrorStore.set(null);
			return;
		}
		if (replyComposer && !replyComposer.mayLeave()) return;
		postNotice = null;
		const from = selectedThreadId;
		forumSelectedThreadIdStore.set(null);
		await tick();
		if (from) revealRow(from, true);
	}

	/** Threads with an answer somebody has begun here, and the title of a new thread that waits (null: none). */
	let begun = new Set<string>();
	let begunThread: string | null = null;
	let begunText = '';
	async function lookForDrafts(..._changed: unknown[]) {
		await tick(); // the form that closes has handed over its words by then
		const channel = effectiveChannel;
		if (!channel || draftSurface === 'glance') return;
		const places = forumDrafts.places(channel);
		const replies = `${draftSurface}:reply:`;
		begun = new Set(places.filter((place) => place.startsWith(replies)).map((place) => place.slice(replies.length)));
		const thread = places.includes(`${draftSurface}:new`) ? forumDrafts.peek(channel, `${draftSurface}:new`) : undefined;
		begunThread = thread ? thread.title.trim() : null;
		begunText = [thread?.title, thread?.body].filter((part) => part?.trim()).join('\n\n');
		void settleTries(channel, places.filter((place) => place === `${draftSurface}:new` || place.startsWith(replies)));
	}
	/** The newest post of a list. Nothing loaded yet: then what somebody sent is at least not from before the last minutes. */
	const newestOf = (posts: ForumPost[] | undefined, loaded = false): number => posts?.length ? Math.max(...posts.map((post) => post.created_at_micros)) : loaded ? 0 : (Date.now() - 300_000) * 1000;
	/** A post that got no answer, when it arrived after all. */
	const sentEarlier = (channel: string, threadId: string | null, tried: ForumTry) => findSent(channel, threadId, $currentUser?.dbUserId ?? 0, tried);
	const looked = new Map<string, number>();
	/** What waits in a form that is not open, and did arrive, is no draft any more. */
	async function settleTries(channel: string, places: string[]): Promise<void> {
		let settled = false;
		for (const place of places) {
			const open = showNewThread ? `${draftSurface}:new` : `${draftSurface}:reply:${selectedThreadId}`;
			const draft = forumDrafts.peek(channel, place);
			if (place === open || !draft?.tried || !sentAsIs(draft) || Date.now() - (looked.get(place) ?? 0) < 10_000) continue;
			looked.set(place, Date.now());
			const thread = place.startsWith(`${draftSurface}:reply:`) ? place.slice(`${draftSurface}:reply:`.length) : null;
			const there = await sentEarlier(channel, thread, draft.tried).catch(() => null);
			const now = there && forumDrafts.peek(channel, place);
			if (!now || now.tried?.body !== draft.tried.body || !sentAsIs(now)) continue;
			forumDrafts.drop(channel, place);
			settled = true;
		}
		if (settled) void lookForDrafts();
	}
	$: void lookForDrafts(effectiveChannel, selectedThreadId, showNewThread, browsing, $currentUser?.dbUserId, $draftsElsewhere);

	function handleCancelNewThread() {
		showNewThread = false;
		// The form's own error said what failed; it does not follow the reader back to the list.
		forumErrorStore.set(null);
	}

	function showCreated(channel: string, post: ForumPost): void {
		if (channel === effectiveChannel) {
			showNewThread = false;
			// The new thread is in the list, also when it carries other labels.
			if (!hasLabels(post, chosenLabels)) chosenLabels = [];
			void selectThread(post);
		}
		expectInThread(channel, post.thread_id, post);
	}
	/** Opening the thread closes the form. With other words in it by now it stays. */
	async function findNewThread(tried: ForumTry, show: () => boolean): Promise<boolean> {
		const channel = effectiveChannel;
		const post = channel ? await sentEarlier(channel, null, tried) : null;
		if (!channel || !post) return false;
		if (channel === effectiveChannel) await loadThreads(channel, true);
		if (show()) showCreated(channel, post);
		return true;
	}
	async function findReply(tried: ForumTry): Promise<boolean> {
		const channel = effectiveChannel, threadId = selectedThreadId;
		const post = channel && threadId ? await sentEarlier(channel, threadId, tried) : null;
		if (!channel || !threadId || !post) return false;
		if (channel === effectiveChannel) await loadPosts(channel, threadId, true);
		return true;
	}

	async function handleCreateNewThread(body: string, title?: string, labels: string[] = []): Promise<true | string | false> {
		if (!effectiveChannel) return false;
		const submittingChannel = effectiveChannel;
		// The form says its own failure (the server's reason); the store's line is not repeated anywhere else.
		const { result: post, failure } = await runAction(() => createThread(submittingChannel, body, title, labelsAsSaved(labels).tags, labelsAsSaved(labels).category || undefined), (done) => Boolean(done));
		if (post) showCreated(submittingChannel, post);
		return post ? true : (failure ?? false);
	}

	async function handleReply(body: string): Promise<true | string | false> {
		if (!effectiveChannel || !selectedThreadId) return false;
		const channel = effectiveChannel;
		const threadId = selectedThreadId;
		// The reply dock says its own failure (the server's reason), beside the draft; no second notice above the article.
		const { result, failure } = await runAction(() => createPost(channel, threadId, body), (done) => Boolean(done));
		if (result) expectInThread(channel, threadId, result);
		return result ? true : (failure ?? false);
	}

	/** An AI that wrote after the post in question has answered; its line goes. */
	$: answeredInThread = (note: AiNote): boolean => {
		const at = selectedPosts.find((post) => post.post_id === note.messageId)?.created_at_micros ?? Infinity;
		return selectedPosts.some((post) => post.author_user_id === note.userId && post.created_at_micros > at);
	};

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
			void loadExtras(channel);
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
			void loadExtras(channel);
		}
	}

	async function chooseLabels(labels: string[]) {
		if (replyComposer && !replyComposer.mayLeave()) return;
		closeLabels();
		postNotice = null;
		browsing = false;
		forumSelectedThreadIdStore.set(null);
		chosenLabels = labels;
	}

	function clearFilters() {
		void chooseLabels([]);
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
			look: async () => {
				if (!effectiveChannel) return true;
				void loadExtras(effectiveChannel);
				return refresh(effectiveChannel);
			}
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
	class:is-reading={Boolean(selectedThread) && !showNewThread && !browsing}
	class:is-composing={showNewThread}
	class:is-browsing={browsing}
	class:has-dock={Boolean(selectedThread) && !showNewThread && !browsing && canCurrentUserPost}
>
	<div class="forum-toolbar" bind:this={toolbarEl}>
		{#if selectedThread || showNewThread || browsing}
			{#if $isMobile}<span hidden use:closeOnBack={() => void returnToThreads()}></span>{/if}
			<button type="button" class="w-btn w-btn--quiet forum-back" on:click={() => void returnToThreads()}>
				<Icon name="chevLeft" size={16} />
				{$_('forum_channel.threads')}
			</button>
		{/if}
		<div class="forum-filters">
			<Tooltip text={$_('forum_labels.browse')} disabled={!browseIconOnly}>
				<button type="button" class="w-btn w-btn--quiet forum-browse-open" aria-expanded={browsing} on:click={() => void toggleBrowse()}>
					<Icon name="layers" size={16} />
					<span class="forum-new-label" use:watchHidden={(hidden) => (browseIconOnly = hidden)}>{$_('forum_labels.browse')}</span>
				</button>
			</Tooltip>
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

	{#if labelDraft}
		<form
			class="forum-category-editor"
			on:submit|preventDefault={() => void commitLabels()}
			use:closeLabelsOnEscape
		>
			<span class="forum-category-editor-label" id="forum-labels-of-{draftSurface}">{$_('forum_labels.labels_of', { values: { title: labelDraft.thread.title } })}</span>
			<ForumLabelPicker options={labelOptions} bind:value={labelDraft.labels} bind:pending={labelDraft.pending} labelledby="forum-labels-of-{draftSurface}" disabled={savingLabels} />
			<button type="submit" class="w-btn w-btn--sm" aria-busy={savingLabels} disabled={savingLabels}>{$_('forum_labels.save')}</button>
			<button type="button" class="w-btn w-btn--sm w-btn--quiet" disabled={savingLabels} on:click={() => closeLabels(true)}>{$_('common.cancel')}</button>
			{#if labelError}<p class="w-field-error" role="alert"><Icon name="alert" size={14} />{labelError}</p>{/if}
		</form>
	{/if}

	{#if browsing}
		<ForumBrowse
			labels={forumLabels}
			saved={extras?.labels ?? []}
			threads={allThreads}
			canEdit={extras?.canSetLabels ?? false}
			onLabel={(name) => void chooseLabels([name])}
			onOpen={(thread) => void selectThread(thread)}
			threadThing={(thread) => threadThing(thread, effectiveChannel, $forumAuthors, canCurrentUserPost, $currentUser, canManageForumPost, canDeleteForumPost)}
			onSave={handleSaveLabels}
		/>
	{:else}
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
					<ForumLabelBar labels={forumLabels} chosen={chosenLabels} total={allThreads.length} onChoose={(labels) => void chooseLabels(labels)} />
					{#if extras && extras.toGive > 0}
						<p class="forum-award-note"><Icon name="award" size={16} />{$_('forum_awards.you_have', { values: { count: extras.toGive } })}</p>
					{/if}
					<div class="forum-list-top">
						<h2 class="forum-list-head" id="forum-list-head-{draftSurface}">
							<span class="w-kicker">{chosenLabels.length ? chosenLabels.join(' + ') : $_('forum_channel.threads')}</span>
							<span class="w-count">{listedThreads.length}</span>
						</h2>
						{#if knowsReplies && listedThreads.length > 0}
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
				{#if begunThread !== null && !showNewThread && canCurrentUserPost}
					<UnfinishedLine title={begunThread} text={begunText} onopen={() => void handleNewThread()} ondiscard={() => { if (effectiveChannel) forumDrafts.drop(effectiveChannel, `${draftSurface}:new`); begunThread = null; }} />
				{/if}
				{#if allThreads.length === 0}
					<EmptyState
						class="forum-empty"
						icon="forum"
						as="p"
						title={$_('forum_channel.no_threads_in', { values: { channel: channelName } })}
						text={$_('forum_channel.longer_text')}
					/>
				{:else if listedThreads.length === 0}
					<EmptyState class="forum-empty" icon="search" as="p" title={$_('forum.empty_match_title')} text={$_('forum.empty_match_text')} />
					<div class="forum-empty-actions">
						<button type="button" class="w-btn w-btn--sm" on:click={clearFilters}>{$_('forum.clear_filters')}</button>
					</div>
				{:else}
					<ul class="forum-post-rows">
						{#each listedThreads as thread (thread.post_id)}
							<li>
								<ForumPostRow
									{thread}
									active={thread.post_id === selectedThreadId}
									sortedByVotes={sort === 'top'}
									begun={begun.has(thread.post_id)}
									read={readMarks.has(thread.thread_id)}
									fresh={forumHasNewReplies(thread, readMarks.get(thread.thread_id), $currentUser?.dbUserId)}
									arrivals={newThreads}
									{chosenLabels}
									awards={awardsOn(extras?.awards, thread.post_id).length}
									onClick={() => void selectThread(thread)}
									itself={threadThing(thread, effectiveChannel, $forumAuthors, canCurrentUserPost, $currentUser, canManageForumPost, canDeleteForumPost)}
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
							{labelOptions}
							initialLabels={chosenLabels}
							channelId={effectiveChannel}
							placeholder={$_('forum.reply_start_placeholder')}
							onSubmit={handleCreateNewThread}
							newest={() => newestOf($forumThreadsStore, $forumThreadsLoadedStore)}
							findSent={findNewThread}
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
											<ForumLabelTags labels={starterLabels} />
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
										<ForumScore standing={extras?.people[threadStarter.author_user_id]} name={starterName} />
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
											<div class="forum-gallery-file-item" use:thing={pictureThing({ title: attachment.name, url: attachment.url })} class:last-item={index === 3 && starterAttachments.length > 4}>
												<a data-thing-link href={resolveForumFileUrl(attachment.url)} target="_blank" rel="noopener noreferrer" title={attachment.name}>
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
												<a class="forum-file-card" use:thing={uploadThing(attachment.name, attachment.url)} href={resolveForumFileUrl(attachment.url)} target="_blank" rel="noopener noreferrer">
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
									{#if !givingAward && canGiveAward(extras, $currentUser?.dbUserId, threadStarter)}
										<button type="button" class="w-btn w-btn--quiet forum-give-award" on:click={() => (givingAward = true)}><Icon name="award" size={14} />{$_('forum_awards.give')}</button>
									{/if}
									<ThingDots class="w-ibtn forum-more" label={$_('forum_channel.thread_actions')} size={18} thing={openedThing(threadThing(threadStarter, effectiveChannel, $forumAuthors, canCurrentUserPost, $currentUser, canManageForumPost, canDeleteForumPost))} />
								</div>
								{#if starterVoteNote}<p class="forum-vote-source">{starterVoteNote}</p>{/if}
								<ForumAwards
									awards={awardsOn(extras?.awards, threadStarter.post_id)}
									bind:giving={givingAward}
									to={starterName}
									left={extras?.toGive ?? 0}
									onGive={(why) => handleGiveAward(threadStarter as ForumPost, why)}
									onTakeOff={handleTakeOffAward}
									{draftSurface}
									postId={threadStarter.post_id}
								/>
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
										arrivals={newReplies}
										isSolution={reply.is_solution}
										byAuthor={reply.author_user_id === threadStarter?.author_user_id}
										onQuote={canCurrentUserPost ? (body) => quotePost(reply, body) : null}
										standing={extras?.people[reply.author_user_id]}
										awards={awardsOn(extras?.awards, reply.post_id)}
										canGiveAward={canGiveAward(extras, $currentUser?.dbUserId, reply)}
										awardsLeft={extras?.toGive ?? 0}
										onGiveAward={(why) => handleGiveAward(reply, why)}
										onTakeOffAward={handleTakeOffAward}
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

					<div class="forum-ai-seen"><AiSeenLine channelId={effectiveChannel ?? ''} threadId={selectedThreadId} answered={answeredInThread} /></div>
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
							newest={() => newestOf(selectedPosts)}
							findSent={findReply}
							onExpandedChange={(open) => (replyDockOpen = open)}
						/>
						{/key}
					{/if}
				{/if}
			</div>
		{/if}
	</div>
	{/if}
</div>
