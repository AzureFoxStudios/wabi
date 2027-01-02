<script lang="ts">
	import { thing } from '$lib/context-menu/thing';
	import { pictureThing, uploadThing } from '$lib/context-menu/pictureThing';
	import { _ } from '$lib/i18n';
	import ProfileMedia from './ProfileMedia.svelte';
	import { mediaUrl } from '$lib/mediaUrl';
	import ForumBody from './ForumBody.svelte';
	import { forumAuthors, canManageForumPost } from '$lib/forumIdentity';
	import { staffPeerActions } from '$lib/staffPeerActions';
	import { currentUser } from '$lib/presenceIdentity';
	import type { ForumPost } from '$lib/forumStore';
	import { formatForumTime, extractForumAttachments, resolveForumFileUrl, stripForumImageMarkdown, formatForumFileSize } from '$lib/forumStore';
	import { forumMillis, forumScore, forumVersionNote, forumVoteLabel, forumVoteSourceNote, forumVoteState } from '$lib/forumView';
	import { forumShareItems } from '$lib/forumMenus';
	import { inkFor } from '$lib/theme/identity';
	import type { Arrivals } from '$lib/arrivals';
	import { slideInWhenSeen } from '$lib/actions/slideInWhenSeen';
	import { slugify } from '$lib/objectRefRegistry';
	import Icon from './ui/Icon.svelte';
	import Menu from './ui/Menu.svelte';
	import Notice from './ui/Notice.svelte';
	import ForumAwards from './ForumAwards.svelte';
	import ForumScore from './ForumScore.svelte';
	import type { ForumAward, ForumStanding } from '$lib/forumExtras';

	export let reply: ForumPost;
	export let isSolution = false;
	/** Written by the person who started the thread. */
	export let byAuthor = false;
	export let onVote: (direction: 'up' | 'down') => void;
	export let onMarkSolution: () => void;
	export let channelId: string;
	export let onDelete: () => void = () => {};
	export let deleting = false;
	export let voting = false;
	export let canVote = true;
	/** False for a guest, whose votes the server refuses: the score shows without buttons. */
	export let votesOffered = true;
	/** Offered to the thread's author on other people's replies, and to moderators (forumCanMarkSolution). */
	export let canMarkSolution = true;
	/** Puts words of this reply in the reader's own answer. Null for someone who cannot answer. */
	export let onQuote: ((body: HTMLElement | null) => void) | null = null;
	/** The solution request for this reply is running. */
	export let marking = false;
	/** A failure of an action on this reply, said under its actions (§7.16). */
	export let notice: { title: string; text: string; error: string } | null = null;
	export let onDismissNotice: (actions: HTMLElement | null) => void = () => {};
	export let draftSurface = 'center';
	/** Replies that came in while the thread was open slide in. */
	export let arrivals: Arrivals | undefined = undefined;

	export let standing: ForumStanding | undefined = undefined;
	export let awards: ForumAward[] = [];
	export let canGiveAward = false;
	export let awardsLeft = 0;
	export let onGiveAward: (why: string) => Promise<string | null> = async () => null;
	export let onTakeOffAward: (award: ForumAward) => Promise<string | null> = async () => null;

	let givingAward = false;
	let actionsEl: HTMLElement | null = null;
	let bodyEl: HTMLElement | null = null;
	$: myVote = reply.my_vote;
	$: voteNote = forumVoteSourceNote(reply, $_);
	$: up = forumVoteState('up', myVote, voting, reply.vote_final);
	$: down = forumVoteState('down', myVote, voting, reply.vote_final);
	$: noteId = `forum-vote-note-${draftSurface}-${reply.post_id}`;

	/** The notice lands in view: the reading pane scrolls only if it would fall outside. */
	function reveal(node: HTMLElement) {
		node.scrollIntoView?.({ block: 'nearest' });
	}

	$: author = $forumAuthors.get(reply.author_user_id);
	$: authorName = author?.username ?? $_('forum_channel.member_number', { values: { id: reply.author_user_id } });
	$: attachments = reply.attachments ?? extractForumAttachments(reply.body);
	$: textBody = stripForumImageMarkdown(reply.body);
	$: score = forumScore(reply);
	$: menuItems = forumShareItems(
		{
			kind: 'forum_post' as const,
			id: reply.thread_id, // the forum opens threads: a reply is found in its own
			slug: slugify(reply.title),
			title: reply.title,
			channelId,
			subtitle: author?.username,
		},
		canManageForumPost($currentUser, reply.author_user_id, author?.highestRole, $staffPeerActions.adminsOnAdmins)
			? [{ id: 'delete-reply', label: $_('forum_channel.delete_reply'), icon: 'trash', danger: true, disabled: deleting, onSelect: onDelete }]
			: [],
	);
	$: edited = forumVersionNote(reply, formatForumTime);
</script>

<article class="forum-reply" data-forum-post={reply.post_id} class:is-solution={isSolution} tabindex="-1" aria-label={$_('forum.reply_from', { values: { name: authorName } })} use:slideInWhenSeen={{ id: reply.post_id, arrivals }}>
	<span class="forum-av forum-av--28" style={$inkFor(author?.color || author?.roleColor)} aria-hidden="true">
		{#if author?.profilePicture}<ProfileMedia src={mediaUrl(author.profilePicture)} alt="" />{:else}{(authorName.trim().charAt(0) || '?').toUpperCase()}{/if}
	</span>
	<div class="forum-reply-main">
		<p class="forum-reply-meta">
			<span class="forum-reply-author" style={$inkFor(author?.color || author?.roleColor)} title={author ? undefined : $_('forum_channel.author_not_in_directory')}>{authorName}</span>
			{#if byAuthor}<span class="forum-reply-role">{$_('forum.thread_author')}</span>{/if}
			<ForumScore {standing} name={authorName} />
			<time class="forum-reply-time" datetime={new Date(forumMillis(reply.created_at_micros)).toISOString()}>{formatForumTime(reply.created_at_micros)}</time>
			{#if reply.edited_at_micros}<span class="forum-reply-edited">{edited}</span>{/if}
			{#if isSolution}<span class="forum-solved"><Icon name="checkCircle" size={14} />{$_('forum.solution')}</span>{/if}
		</p>
		<div class="forum-reply-body" bind:this={bodyEl}><ForumBody text={textBody} /></div>
		{#if attachments.length > 0}
			<div class="forum-files-gallery" class:has-more={attachments.length > 4}>
				{#each attachments.slice(0, 4) as attachment, index}
					<div class="forum-gallery-file-item" use:thing={pictureThing({ title: attachment.name, url: attachment.url })} class:last-item={index === 3 && attachments.length > 4}>
						<a data-thing-link href={resolveForumFileUrl(attachment.url)} target="_blank" rel="noopener noreferrer" title={attachment.name}>
							<img
								src={resolveForumFileUrl(attachment.url)}
								alt={attachment.name}
								class="forum-gallery-file-image"
								loading="lazy"
								decoding="async"
							/>
						</a>
						{#if index === 3 && attachments.length > 4}
							<div class="forum-more-overlay">
								<span class="forum-more-count">+{attachments.length - 4}</span>
							</div>
						{/if}
					</div>
				{/each}
			</div>
			{#if attachments.length > 4}
				<div class="forum-file-card-list">
					{#each attachments.slice(4) as attachment}
						<a class="forum-file-card" use:thing={uploadThing(attachment.name, attachment.url)} href={resolveForumFileUrl(attachment.url)} target="_blank" rel="noopener noreferrer">
							<Icon name="file" size={18} />
							<span class="forum-file-card-name">{attachment.name}</span>
							{#if attachment.size}<span class="forum-file-card-size">{formatForumFileSize(attachment.size)}</span>{/if}
						</a>
					{/each}
				</div>
			{/if}
		{/if}
		<div class="forum-actions" bind:this={actionsEl}>
			{#if votesOffered}
				<div class="forum-vote" role="group" aria-label={$_('forum.votes_on_reply', { values: { name: authorName } })} aria-busy={voting}>
					<button
						type="button"
						class="forum-vote-btn"
						aria-pressed={up.pressed}
						aria-label={forumVoteLabel('up', score)}
						aria-disabled={up.locked ? 'true' : undefined}
						aria-describedby={myVote ? noteId : undefined}
						disabled={!canVote}
						on:click={() => onVote('up')}
					><Icon name="chevUp" size={16} /></button>
					<span class="forum-vote-score" aria-hidden="true">{score}</span>
					<button
						type="button"
						class="forum-vote-btn"
						aria-pressed={down.pressed}
						aria-label={forumVoteLabel('down', score)}
						aria-disabled={down.locked ? 'true' : undefined}
						aria-describedby={myVote ? noteId : undefined}
						disabled={!canVote}
						on:click={() => onVote('down')}
					><Icon name="chevDown" size={16} /></button>
					{#if myVote && !reply.vote_final}<span id={noteId} hidden>{$_('forum.vote_locked')}</span>{/if}
				</div>
			{:else}
				<p class="forum-score">{$_('forum.score', { values: { count: score } })}</p>
			{/if}
			{#if onQuote}
				<!-- Pressing keeps the reader's selection, so that it is still there to be quoted. -->
				<button type="button" class="w-btn w-btn--quiet forum-quote" on:mousedown|preventDefault on:click={() => onQuote?.(bodyEl)}>
					<Icon name="quote" size={14} />
					{$_('forum.quote')}
				</button>
			{/if}
			{#if canMarkSolution && !isSolution}
				<button type="button" class="w-btn w-btn--quiet forum-mark-solution" aria-busy={marking} aria-disabled={marking ? 'true' : undefined} on:click={() => { if (!marking) onMarkSolution(); }}>
					<Icon name="check" size={14} />
					{$_('forum.mark_solution')}
				</button>
			{/if}
			{#if canGiveAward && !givingAward}
				<button type="button" class="w-btn w-btn--quiet forum-give-award" on:click={() => (givingAward = true)}><Icon name="award" size={14} />{$_('forum_awards.give')}</button>
			{/if}
		</div>
		{#if voteNote}<p class="forum-vote-source">{voteNote}</p>{/if}
		<ForumAwards {awards} bind:giving={givingAward} to={authorName} left={awardsLeft} onGive={onGiveAward} onTakeOff={onTakeOffAward} {draftSurface} postId={reply.post_id} />
		{#if notice}
			<div class="forum-post-notice" use:reveal>
				<Notice title={notice.title} text={notice.text} error={notice.error} ondismiss={() => onDismissNotice(actionsEl)} />
			</div>
		{/if}
	</div>
	<div class="forum-reply-tools">
		<Menu class="w-ibtn forum-more" label={$_('forum.reply_actions')} triggerLabel={$_('forum.actions_for_reply', { values: { name: authorName } })} align="end" items={menuItems}>
			<Icon name="more" />
		</Menu>
	</div>
</article>
