<!-- A page that is drawn when it comes near the screen and forgotten when it is far away. Its size is known before, so nothing jumps. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import type { ImagePage } from '$lib/readerWorkspace';
	import ReaderImageAnnotator from './ReaderImageAnnotator.svelte';

	let { image, pageIndex, documentKey, onopen }: { image: ImagePage; pageIndex: number; documentKey: string; onopen: () => void } = $props();
	let place = $state<HTMLElement | null>(null);
	let near = $state(false);
	let drawn = $state('');
	let failed = $state(false);
	const empty = $derived(`data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${image.width}" height="${image.height}"><rect width="100%" height="100%" fill="#fff"/></svg>`)}`);

	$effect(() => {
		if (!place) return;
		const watcher = new IntersectionObserver((entries) => { near = entries.at(-1)?.isIntersecting ?? false; }, { root: place.closest('.reader-viewport'), rootMargin: '150%' });
		watcher.observe(place);
		return () => watcher.disconnect();
	});
	$effect(() => {
		if (!near || !image.draw) return;
		const stop = new AbortController();
		let url = '';
		failed = false;
		image.draw(stop.signal).then((made) => {
			url = made;
			if (stop.signal.aborted) URL.revokeObjectURL(made);
			else drawn = made;
		}, () => { if (!stop.signal.aborted) failed = true; });
		return () => {
			stop.abort();
			drawn = '';
			if (url) URL.revokeObjectURL(url);
		};
	});
</script>

<div bind:this={place} class="drawn-page" class:upright={(image.height ?? 0) > (image.width ?? 0)} aria-busy={near && !drawn && !failed}>
	{#if failed}<p role="alert">{$_('rti.page_failed', { values: { n: pageIndex + 1 } })}</p>{/if}
	<ReaderImageAnnotator image={{ ...image, url: drawn || empty }} {pageIndex} {documentKey} on:open={onopen} />
</div>

<style>
	/* A printed page as wide as a large screen is too big to read. */
	.upright { max-width: 960px; margin-inline: auto; }
	p { margin: 0 0 12px; text-align: center; }
</style>
