<script lang="ts">
	import { _ } from '$lib/i18n';
	import { forumAuthors } from '$lib/forumIdentity';
	import type { ForumPost } from '$lib/forumStore';
	import { formatForumTime, extractForumAttachments, resolveForumFileUrl, stripForumImageMarkdown } from '$lib/forumStore';
	import { wikiCardExcerpt } from '$lib/forumPreview';
	import { forumPoints, forumScore } from '$lib/forumView';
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
	export let onClick: () => void;
	export let channelId: string;
	/** Threads that came in while the list was on screen slide in. */
	export let arrivals: Arrivals | undefined = undefined;

	$: author = $forumAuthors.get(thread.author_user_id);
	$: authorName = author?.username ?? `Member #${thread.author_user_id}`;
	$: labels = labelsOf(thread).filter((label) => !chosenLabels.some((chosen) => sameLabel(chosen, label)));
	$: excerpt = wikiCardExcerpt(stripForumImageMarkdown(thread.body));
	$: attachments = thread.attachments ?? extractForumAttachments(thread.body);
	$: previewImages = attachments.slice(0, 3);
	$: points = forumPoints(forumScore(thread));
	$: menuItems = forumShareItems({
		kind: 'forum_post',
		id: thread.post_id,
		slug: slugify(thread.title),
		title: thread.title,
		channelId,
		subtitle: author?.username,
	});
</script>

<!-- The row is one button (Enter opens the thread); its ⋯ sits beside it, never inside it. -->
<div class="forum-post-row" class:active use:slideInWhenSeen={{ id: thread.post_id, arrivals }}>
	<button type="button" class="forum-post-row-open" aria-current={active ? 'true' : undefined} on:click={onClick}>
		{#if labels.length > 0 || thread.is_solution}
			<span class="forum-post-row-kicker">
				<ForumLabelTags {labels} max={3} />
				{#if thread.is_solution}<span class="forum-solved"><Icon name="checkCircle" size={14} />{$_('forum.solved')}</span>{/if}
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
		<span class="forum-post-row-meta">
			<span class="forum-post-row-author" title={author ? undefined : 'This author is not in the server member directory.'}>{authorName}</span>
			<span aria-hidden="true">·</span>
			<span>{formatForumTime(thread.created_at_micros)}</span>
			<span aria-hidden="true">·</span>
			<span>{points}</span>
			{#if thread.reply_count !== undefined}
				<span aria-hidden="true">·</span>
				<span class="forum-post-row-replies"><Icon name="reply" size={12} />{thread.reply_count} {$_(thread.reply_count === 1 ? 'forum_channel.reply_singular' : 'forum_channel.reply_plural')}</span>
			{/if}
			{#if awards > 0}
				<span aria-hidden="true">·</span>
				<span class="forum-post-row-replies"><Icon name="award" size={12} />{$_('forum_awards.count', { values: { count: awards } })}</span>
			{/if}
			{#if attachments.length > 0}<span class="sr-only">, {attachments.length} {attachments.length === 1 ? 'image' : 'images'}</span>{/if}
		</span>
	</button>
	<div class="forum-post-row-tools">
		<Menu class="w-ibtn forum-more" label="Thread actions" triggerLabel={`Actions for ${thread.title}`} align="end" items={menuItems}>
			<Icon name="more" />
		</Menu>
	</div>
</div>
