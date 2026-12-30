<script lang="ts">
	import { _ } from '$lib/i18n';
	import { createEventDispatcher, onMount } from 'svelte';
	import Icon from '../ui/Icon.svelte';
	import { thing } from '$lib/context-menu/thing';

	const dispatch = createEventDispatcher<{
		select: string;
	}>();

	let gifs: any[] = [];
	let gifLoading = false;
	let gf: { trending: (args: { limit: number }) => Promise<{ data: any[] }>; search: (query: string, args: { limit: number }) => Promise<{ data: any[] }> } | null = null;
	let giphyInitPromise: Promise<void> | null = null;
	let gifSearchQuery = '';
	let giphyStatus: 'unknown' | 'ready' | 'missing' | 'error' = 'unknown';
	let searchTimer: ReturnType<typeof setTimeout> | null = null;
	const GIF_PAGE_SIZE = 12;

	async function ensureGiphyClient(): Promise<void> {
		if (gf || giphyInitPromise) return;
		if (!import.meta.env.VITE_GIPHY_API_KEY) {
			giphyStatus = 'missing';
			return;
		}
		giphyInitPromise = import('@giphy/js-fetch-api')
			.then((mod) => {
				gf = new mod.GiphyFetch(import.meta.env.VITE_GIPHY_API_KEY);
				giphyStatus = 'ready';
			})
			.catch((error) => {
				giphyStatus = 'error';
			console.error('Failed to load GIPHY SDK:', error);
			})
			.finally(() => {
				giphyInitPromise = null;
			});
		await giphyInitPromise;
	}

	async function loadTrendingGifs() {
		await ensureGiphyClient();
		if (!gf) return;
		gifLoading = true;
		try {
			const { data } = await gf.trending({ limit: GIF_PAGE_SIZE });
			gifs = data;
		} catch (error) {
			giphyStatus = 'error';
			console.error('Error fetching trending GIFs:', error);
			gifs = [];
		}
		gifLoading = false;
	}

	async function searchGifs() {
		if (searchTimer) clearTimeout(searchTimer);
		searchTimer = setTimeout(() => void searchGifsNow(), 250);
	}

	async function searchGifsNow() {
		await ensureGiphyClient();
		if (!gf) return;
		if (!gifSearchQuery.trim()) {
			loadTrendingGifs();
			return;
		}
		gifLoading = true;
		try {
			const { data } = await gf.search(gifSearchQuery, { limit: GIF_PAGE_SIZE });
			gifs = data;
		} catch (error) {
			giphyStatus = 'error';
			console.error('Error fetching GIFs:', error);
		}
		gifLoading = false;
	}

	function selectGif(gif: any) {
		dispatch('select', gif.images.fixed_height.url);
	}

	onMount(() => void loadTrendingGifs());
</script>

<div class="gif-picker">
	<div class="w-field gif-search">
		<Icon name="search" size={16} />
		<input
			type="search"
			placeholder={$_('gif_picker.placeholder')}
			aria-label={$_('gif_picker.label')}
			bind:value={gifSearchQuery}
			on:input={searchGifs}
		/>
	</div>
	<div class="gif-grid" class:loading={gifLoading}>
		{#if giphyStatus === 'missing'}
			<p>{$_('gif_picker.not_configured')}</p>
		{:else if giphyStatus === 'error'}
			<p role="alert">{$_('gif_picker.unavailable')}</p>
		{:else if gifLoading && gifs.length === 0}
			<p role="status">{$_('gif_picker.loading')}</p>
		{:else if gifs.length === 0}
			<p>{$_('gif_picker.none')}</p>
		{:else}
			{#each gifs as gif (gif.id)}
				<button type="button" class="gif-item" use:thing={{ kind: 'gif', title: gif.title || 'GIF', actions: () => ({ open: { label: $_('thing_menu.send'), icon: 'send', run: () => selectGif(gif) }, copyLink: gif.images.fixed_height.url }) }} on:click={() => selectGif(gif)}>
					<img src={gif.images.fixed_height_small.url} alt={gif.title} loading="lazy" decoding="async" />
				</button>
			{/each}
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
