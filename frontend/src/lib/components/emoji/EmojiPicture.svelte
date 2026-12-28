<script lang="ts">
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
	import { catalogCharacter } from '$lib/builtInEmoji';
	import { stickerPoster } from '$lib/stickers/catalog';
	import { inspectUpload, localImage } from '$lib/stickers/images';
	import { automaticMotion } from '$lib/stickers/preferences';
	import type { Emoji } from '$lib/socket-types';

	let { emoji, previewing = false }: { emoji: Emoji; previewing?: boolean } = $props();
	const glyph = $derived(catalogCharacter(emoji));
	const preview = $derived(previewing && $automaticMotion ? emoji.url : stickerPoster(emoji));
	const pause = $derived(!$automaticMotion && emoji.isCustom ? localImage(emoji.url) : null);
	let still = $state<string>();
	let unavailable = $state(false);
	$effect(() => {
		const path = pause;
		unavailable = false;
		if (!path) return;
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), 12000);
		let live = true;
		let image: string | undefined;
		void inspectUpload(path, controller.signal).then(data => {
			if (!live) return;
			if (controller.signal.aborted) { unavailable = true; return; }
			if (data) image = URL.createObjectURL(data.still);
			still = image ?? path;
		}).catch(() => { if (live) unavailable = true; }).finally(() => clearTimeout(timeout));
		return () => {
			live = false;
			controller.abort();
			clearTimeout(timeout);
			if (image) URL.revokeObjectURL(image);
			still = undefined;
		};
	});
</script>

{#if glyph}
	<span aria-hidden="true" class="glyph">{glyph}</span>
{:else if unavailable}
	<span class="glyph" aria-hidden="true">{emoji.name[0]?.toUpperCase()}</span>
{:else if !pause || still}
	<img src={shownUrl(pause ? still : preview)} alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />
{:else}
	<span class="glyph" aria-hidden="true">…</span>
{/if}

<style>
	img, .glyph {
		display: block;
		width: var(--picture-size, 28px);
		height: var(--picture-size, 28px);
		max-width: 100%;
		object-fit: contain;
		line-height: 1;
		font-size: calc(var(--picture-size, 28px) * .88);
		text-align: center;
	}
</style>
