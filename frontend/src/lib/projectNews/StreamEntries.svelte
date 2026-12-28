<!-- What happened in a project between two messages of its Discussion: cards, posts, pages and pictures, in order. -->
<script lang="ts">
	import StreamCards from '$lib/components/message/StreamCards.svelte';
	import StreamRow from '$lib/components/message/StreamRow.svelte';
	import { colorOf, namesIn } from '$lib/components/message/streamPeople';
	import { guessGalleryMediaKind } from '$lib/galleryFilter';
	import { _ } from '$lib/i18n';
	import type { ProjectCardsState } from '$lib/projectCards';
	import type { NewsPicture, ProjectNews } from './news';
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
	function uploaders(pictures: NewsPicture[]): { who: number[]; rest: string; does: string } {
		const all = [...new Set(pictures.flatMap((picture) => picture.byUserId ?? []))];
		const who = all.length > 3 ? all.slice(0, 2) : all;
		const n = pictures.length;
		const files = pictures.some((picture) => guessGalleryMediaKind(picture.mime, picture.name) !== 'image');
		return {
			who,
			rest: all.length > 3 ? $_('project_news.others', { values: { n: all.length - 2 } }) : all.length ? '' : $_('project_news.somebody'),
			does: $_(`project_news.${all.length > 1 ? 'together_' : ''}added_${files ? 'file' : 'picture'}${n === 1 ? '' : 's'}`, { values: { n } })
		};
	}
</script>

{#if hidden}
	<div class="earlier"><button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={() => (all = true)}>{$_('project_news.show_earlier', { values: { n: hidden } })}</button></div>
{/if}
{#each shown as entry (entry.key)}
	{#if entry.kind === 'cards'}
		<StreamCards cards={entry.cards} state={cards} />
	{:else if entry.kind === 'pictures'}
		<StreamRow kind="stream-news" at={entry.at} {...uploaders(entry.pictures)} {nameOf} colorOf={$colorOf}>
			<Pictures pictures={entry.pictures} {channelId} {nameOf} colorOf={$colorOf} />
		</StreamRow>
	{:else}
		<StreamRow kind="stream-news" at={entry.at} {...headline(entry)} {nameOf} colorOf={$colorOf}>
			<Written {entry} {channelId} {nameOf} colorOf={$colorOf} />
		</StreamRow>
	{/if}
{/each}

<style>
	.earlier { box-sizing:border-box; margin:18px 0 0; padding-left:var(--stream-text-x); }
</style>
