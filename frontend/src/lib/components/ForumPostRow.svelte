<script lang="ts">
	import { _ } from '$lib/i18n';
	import { forumAuthors } from '$lib/forumIdentity';
	import type { ForumPost } from '$lib/forumStore';
	import { formatForumTime, extractForumAttachments, resolveForumFileUrl, stripForumImageMarkdown } from '$lib/forumStore';
	import { wikiCardExcerpt } from '$lib/forumPreview';
	import { forumActivity, forumScore } from '$lib/forumView';
	import { forumShareItems } from '$lib/forumMenus';
	import type { Arrivals } from '$lib/arrivals';
	import { slideInWhenSeen } from '$lib/actions/slideInWhenSeen';
	import { slugify } from '$lib/objectRefRegistry';
	import { labelsOf, sameLabel } from '$lib/forumLabels';
	import ForumLabelTags from './ForumLabelTags.svelte';
	import Icon from './ui/Icon.svelte';
	import Menu from './ui/Menu.svelte';

	export let thread: ForumPost;
	export let active = false;
	/** The labels the list is narrowed to; every row has them, so no row repeats them. */
	export let chosenLabels: string[] = [];
	/** How many awards the thread's first post has. */
	export let awards = 0;
	/** Opened before on this device. */
	export let read = false;
	/** Others answered since it was open here (forumHasNewReplies). */
	export let fresh = false;
	/** The list goes by votes: then every row says its score. */
	export let sortedByVotes = false;
	export let onClick: () => void;
	export let channelId: string;
	/** Threads that came in while the list was on screen slide in. */
	export let arrivals: Arrivals | undefined = undefined;

	$: author = $forumAuthors.get(thread.author_user_id);
	$: authorName = author?.username ?? $_('forum_channel.member_number', { values: { id: thread.author_user_id } });
	$: labels = labelsOf(thread).filter((label) => !chosenLabels.some((chosen) => sameLabel(chosen, label)));
	$: excerpt = wikiCardExcerpt(stripForumImageMarkdown(thread.body));
	$: attachments = thread.attachments ?? extractForumAttachments(thread.body);
	$: previewImages = attachments.slice(0, 3);
	$: score = forumScore(thread);
	// An older server says nothing about replies: then the row only says when the thread began.
	$: replies = thread.reply_count ?? 0;
	$: solved = thread.has_solution || thread.is_solution;
	$: lastName = thread.last_reply_user_id === undefined
		? ''
		: ($forumAuthors.get(thread.last_reply_user_id)?.username ?? $_('forum_channel.member_number', { values: { id: thread.last_reply_user_id } }));
	$: menuItems = forumShareItems({
		kind: 'forum_post',
		id: thread.post_id,
		slug: slugify(thread.title),
		title: thread.title,
		channelId,
		subtitle: author?.username,
	});
</script>

<!-- The row is one button (Enter opens the thread); its ⋯ sits beside it, never inside it.
     Beside an open thread and on phones the facts run on under the words; a wide list gives the
     replies and the latest one a column each (forum.css). -->
<div class="forum-post-row" class:active class:is-read={read && !fresh} data-forum-row={thread.post_id} use:slideInWhenSeen={{ id: thread.post_id, arrivals }}>
	<button type="button" class="forum-post-row-open" aria-current={active ? 'true' : undefined} on:click={onClick}>
		<span class="forum-post-row-words">
			{#if fresh || labels.length > 0 || solved}
				<span class="forum-post-row-kicker">
					{#if fresh}<span class="w-kicker forum-post-row-fresh">{$_('forum.new_replies')}</span>{/if}
					<ForumLabelTags {labels} max={3} />
					{#if solved}<span class="forum-solved"><Icon name="checkCircle" size={14} />{$_('forum.solved')}</span>{/if}
				</span>
			{/if}
			<span class="forum-post-row-title">{thread.title}</span>
			{#if excerpt}<span class="forum-post-row-excerpt">{excerpt}</span>{/if}
			{#if previewImages.length > 0}
				<span class="forum-post-row-images" aria-hidden="true">
					{#each previewImages as attachment}
						<span class="forum-post-row-thumb"><img src={resolveForumFileUrl(attachment.url)} alt="" loading="lazy" decoding="async" /></span>
					{/each}
					{#if attachments.length > previewImages.length}
						<span class="forum-post-row-more-count">+{attachments.length - previewImages.length}</span>
					{/if}
				</span>
			{/if}
		</span>
		<span class="forum-post-row-meta">
			<span class="forum-post-row-by">
				<span class="forum-post-row-author" title={author ? undefined : $_('forum_channel.author_not_in_directory')}>{authorName}</span>
				<span class="forum-post-row-began" class:is-superseded={replies > 0}>{formatForumTime(thread.created_at_micros)}</span>
				{#if score !== 0 || sortedByVotes}<span class="forum-post-row-points" class:is-sorted-by={sortedByVotes}>{$_('forum.points', { values: { count: score } })}</span>{/if}
				{#if awards > 0}<span class="forum-post-row-awards" title={$_('forum_awards.count', { values: { count: awards } })}><Icon name="award" size={12} /><span aria-hidden="true">{awards}</span><span class="sr-only">{$_('forum_awards.count', { values: { count: awards } })}</span></span>{/if}
				{#if attachments.length > 0}<span class="sr-only">{$_('forum.images', { values: { count: attachments.length } })}</span>{/if}
			</span>
			{#if thread.reply_count !== undefined}
				<span class="forum-post-row-replies" class:is-none={replies === 0}>{$_('forum.replies', { values: { count: replies } })}</span>
				{#if replies > 0}
					<span class="forum-post-row-latest">
						<span class="forum-post-row-last">{lastName}</span>
						<span>{formatForumTime(forumActivity(thread))}</span>
					</span>
				{/if}
			{/if}
		</span>
	</button>
	<div class="forum-post-row-tools">
		<Menu class="w-ibtn forum-more" label={$_('forum_channel.thread_actions')} triggerLabel={$_('forum.actions_for', { values: { title: thread.title } })} align="end" items={menuItems}>
			<Icon name="more" />
		</Menu>
	</div>
</div>
