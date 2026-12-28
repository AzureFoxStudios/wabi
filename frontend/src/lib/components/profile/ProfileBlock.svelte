<!-- One block of a profile page as visitors see it. Words are text and nothing else: no markup, no styles. -->
<script lang="ts">
	import Icon from '$lib/components/ui/Icon.svelte';
	import type { IconName } from '$lib/components/ui/icons';
	import ProfileMedia from '$lib/components/ProfileMedia.svelte';
	import { _ } from '$lib/i18n';
	import { mediaUrl } from '$lib/mediaUrl';
	import { pageLink, type Doing, type PageBlock } from '$lib/profilePage/model';

	let { block }: { block: PageBlock } = $props();
	const DOING: Record<Doing, IconName> = { playing: 'gamepad', listening: 'headphones', watching: 'eye', reading: 'bookOpen', making: 'pencil', learning: 'star' };
	let large = $state(-1);
	const links = $derived(block.links.flatMap((link) => {
		const url = pageLink(link.url);
		return url ? [{ href: url.href, host: url.host.replace(/^www\./, ''), label: link.label.trim() }] : [];
	}));
	const heading = $derived(block.title.trim() || (block.type === 'quote' ? '' : $_(`ppage.type_${block.type}`)));
</script>

{#if heading}<div class="pp-head"><h4>{heading}</h4></div>{/if}

{#if block.type === 'about'}
	<p class="pp-text">{block.text}</p>
{:else if block.type === 'quote'}
	<blockquote class="pp-quote"><p>{block.text}</p>{#if block.by.trim()}<footer>{block.by}</footer>{/if}</blockquote>
{:else if block.type === 'now'}
	<ul class="pp-now">
		{#each block.rows.filter((row) => row.text.trim()) as row, i (i)}
			<li><Icon name={DOING[row.doing]} size={18} /><span class="pp-now__what">{$_(`ppage.doing_${row.doing}`)}</span><span class="pp-now__text">{row.text}</span></li>
		{/each}
	</ul>
{:else if block.type === 'top'}
	<ol class="pp-top8">
		{#each block.items.filter((item) => item.trim()) as item, i (i)}<li><span aria-hidden="true">{i + 1}</span>{item}</li>{/each}
	</ol>
{:else if block.type === 'links'}
	<ul class="pp-links">
		{#each links as link, i (i)}
			<li><a href={link.href} target="_blank" rel="noopener noreferrer nofollow"><span>{link.label || link.host}</span>{#if link.label}<small>{link.host}</small>{/if}<Icon name="arrowUpRight" size={14} /></a></li>
		{/each}
	</ul>
{:else if block.type === 'pictures'}
	<div class="pp-pictures" class:pp-pictures--one={block.pictures.length === 1}>
		{#each block.pictures as picture, i (i)}
			<button type="button" class:large={large === i} aria-expanded={large === i} aria-label={picture.alt || $_('ppage.picture_nr', { values: { number: i + 1 } })} onclick={() => (large = large === i ? -1 : i)}>
				<ProfileMedia src={mediaUrl(picture.url)} alt="" decorative />
				{#if picture.alt && large === i}<span>{picture.alt}</span>{/if}
			</button>
		{/each}
	</div>
{:else if block.type === 'play' || block.type === 'hello'}
	{#if block.text.trim()}<p class="pp-text">{block.text}</p>{/if}
	{#if block.styles.length}
		<ul class="pp-words" class:pp-words--lines={block.type === 'hello'}>
			{#each block.styles as style (style)}<li>{$_(`ppage.${block.type}_${style}`)}</li>{/each}
		</ul>
	{/if}
{/if}
