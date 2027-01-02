<!-- What happened between two messages: cards, posts, pages and pictures of a project, and the meetings of any room, in order. -->
<script lang="ts">
	import StreamCards from '$lib/components/message/StreamCards.svelte';
	import StreamRow from '$lib/components/message/StreamRow.svelte';
	import { colorOf, namesIn } from '$lib/components/message/streamPeople';
	import { _ } from '$lib/i18n';
	import type { ProjectCardsState } from '$lib/projectCards';
	import type { ProjectNews } from './news';
	import { meetingRow } from '$lib/meetings/later';
	import Pictures from './Pictures.svelte';
	import { lastDone, type StreamEntry } from './place';
	import Written from './Written.svelte';

	let { entries, cards, news, channelId }: { entries: StreamEntry[]; cards: ProjectCardsState; news: ProjectNews; channelId: string } = $props();

	/** In a project where hardly anybody writes, weeks of news lie between two messages. */
	const LIMIT = 12;
	let all = $state(false);
	const hidden = $derived(all ? 0 : Math.max(0, entries.length - LIMIT));
	const shown = $derived(hidden ? entries.slice(hidden) : entries);
	const nameOf = $derived($namesIn(news.people));

	/** Who did the latest thing to a post or a page, and what it was. */
	function headline(entry: Extract<StreamEntry, { kind: 'post' | 'page' }>): { who: number[]; does: string } {
		if (entry.kind === 'page') {
			const { page } = entry;
			const who = lastDone(page).what === 'edit' ? page.editors?.slice(0, 3) ?? [] : [];
			return who.length
				? { who, does: $_(who.length > 1 ? 'project_news.together_edited_page' : 'project_news.edited_page') }
				: { who: [page.authorUserId], does: $_('project_news.added_page') };
		}
		const { post } = entry;
		const { what } = lastDone(post);
		if (what === 'reply' && post.repliers.length) return { who: [post.repliers[0]], does: $_('project_news.replied') };
		return { who: [post.authorUserId], does: $_(what === 'edit' ? 'project_news.edited_post' : 'project_news.posted') };
	}
</script>

{#if hidden}
	<div class="earlier"><button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={() => (all = true)}>{$_('project_news.show_earlier', { values: { n: hidden } })}</button></div>
{/if}
{#each shown as entry (entry.key)}
	{#if entry.kind === 'cards'}
		<StreamCards cards={entry.cards} state={cards} />
	{:else if entry.kind === 'meeting'}
		{@const MeetingRow = $meetingRow}
		{#if MeetingRow}<MeetingRow meeting={entry.meeting} />{/if}
	{:else if entry.kind === 'pictures'}
		<Pictures pictures={entry.pictures} at={entry.at} changes={news.changes} {channelId} {nameOf} colorOf={$colorOf} />
	{:else}
		<StreamRow kind="stream-news" at={entry.at} {...headline(entry)} {nameOf} colorOf={$colorOf}>
			<Written {entry} change={news.changes.get(entry.key)} {channelId} {nameOf} colorOf={$colorOf} />
		</StreamRow>
	{/if}
{/each}

<style>
	.earlier { box-sizing:border-box; margin:18px 0 0; padding-left:var(--stream-text-x); }
</style>
