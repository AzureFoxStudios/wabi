<script lang="ts">
	import { _ } from '$lib/i18n';
	import { createEventDispatcher, onDestroy, onMount } from 'svelte';
	import Icon from '../ui/Icon.svelte';
	import { createGifFeed, type Gif } from './gifFeed';
	import { thing } from '$lib/context-menu/thing';

	const dispatch = createEventDispatcher<{
		select: string;
	}>();

	const key = import.meta.env.VITE_GIPHY_API_KEY;
	const feed = createGifFeed(async () => {
		const { GiphyFetch } = await import('@giphy/js-fetch-api');
		return new GiphyFetch(key);
	});
	let words = '';
	let field: HTMLInputElement;

	function clear(): void {
		words = '';
		field.focus();
		if (key) void feed.ask('');
	}

	const pick = (gif: Gif): void => { dispatch('select', gif.images.fixed_height.url); };

	onMount(() => { if (key) void feed.ask(''); });
	onDestroy(feed.stop);
</script>

<div class="gif-picker">
	<div class="w-field gif-search">
		<Icon name="search" size={16} />
		<input
			type="search"
			placeholder={$_('gif_picker.placeholder')}
			aria-label={$_('gif_picker.label')}
			bind:this={field}
			bind:value={words}
			on:input={(event) => { if (key) feed.typed(event.currentTarget.value); }}
		/>
		{#if words}
			<button type="button" class="w-ibtn w-ibtn--sm" on:click={clear} aria-label={$_('wiki.clear_search')}><Icon name="x" size={14} /></button>
		{/if}
	</div>
	<div class="gif-grid" class:loading={$feed.state === 'loading' && $feed.gifs.length > 0}>
		{#if !key}
			<p>{$_('gif_picker.not_configured')}</p>
		{:else if $feed.state === 'error'}
			<p role="alert">{$_('gif_picker.unavailable')}</p>
			<button type="button" class="w-btn w-btn--sm gif-retry" on:click={() => void feed.ask(words)}>{$_('common.retry')}</button>
		{:else if $feed.gifs.length > 0}
			{#each $feed.gifs as gif (gif.id)}
				<button type="button" class="gif-item" use:thing={{ kind: 'gif', title: gif.title || 'GIF', actions: () => ({ open: { label: $_('thing_menu.send'), icon: 'send', run: () => pick(gif) }, href: gif.images.fixed_height.url }) }} on:click={() => pick(gif)}>
					<img src={gif.images.fixed_height_small.url} alt={gif.title} loading="lazy" decoding="async" />
				</button>
			{/each}
		{:else if $feed.state === 'loading'}
			<p role="status">{$_('gif_picker.loading')}</p>
		{:else}
			<p>{$_('gif_picker.none')}</p>
		{/if}
	</div>
</div>

<style>
	.gif-picker {
		display: flex;
		flex: 1;
		flex-direction: column;
		min-height: 0;
	}

	.gif-search {
		flex: none;
		width: auto;
		margin: 12px 16px;
	}
	/* As in the emoji search beside it: the button does what the browser's own mark does. */
	.gif-search input::-webkit-search-cancel-button {
		display: none;
	}
	.gif-search .w-ibtn {
		margin-right: -4px;
	}

	.gif-grid {
		flex: 1;
		display: grid;
		grid-template-columns: repeat(2, 1fr);
		align-content: start;
		gap: 4px;
		min-height: 0;
		padding: 0 16px 16px;
		overflow: hidden auto;
		overscroll-behavior: contain;
		transition: opacity var(--w-dur-1) var(--w-ease);
	}
	/* The last results stay while the next ones load. */
	.gif-grid.loading {
		opacity: 0.6;
	}
	.gif-grid p {
		grid-column: 1 / -1;
		margin: 0;
		color: var(--w-mute);
		font: var(--w-t-ui);
	}
	.gif-retry {
		grid-column: 1 / -1;
		justify-self: start;
		margin-top: 8px;
	}

	.gif-item {
		width: 100%;
		height: 120px;
		padding: 0;
		overflow: hidden;
		border: 0;
		border-radius: var(--radius-sm);
		background: var(--w-raise);
		cursor: pointer;
	}
	.gif-item:is(:hover, :focus-visible) {
		outline: 2px solid var(--w-accent);
		outline-offset: -2px;
	}
	.gif-item img {
		display: block;
		width: 100%;
		height: 100%;
		object-fit: cover;
	}
	/* The outline above is drawn under the picture without this. */
	.gif-item:is(:hover, :focus-visible) img {
		padding: 2px;
	}
</style>
