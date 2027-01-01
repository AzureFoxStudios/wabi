<!--
	An opened picture: its small copy at once, and the picture itself as soon as it is here. Both stand
	in the same place, so nothing on top moves. Only a picture with fewer pixels than the frame shrinks to
	its own size when it comes: nobody knows that size before. It fits the size container around it. Whoever goes on to
	the next one stops the download.

	  <PhotoInSteps small={listedPicture(address, item)} full={address} alt="…" bind:stage />
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import { SMALL_EDGE } from '$lib/components/chat/smallCopy';
	import { replacementUrl, signedUploadUrl } from '$lib/fileLinks/uploadLinkStore';

	interface Props {
		small: string;
		full: string;
		alt: string;
		/** The small one is a copy for sure. Otherwise its size has to tell: an address without a copy answers with the picture itself. */
		isCopy?: boolean;
		/** Starts at `coming` by itself, also when the same picture is opened again. `failed`: only the small one is here, or none. Setting it to `coming` tries again. */
		stage?: 'coming' | 'here' | 'failed';
		/** The picture itself is here, with its real size. */
		onhere?: (image: HTMLImageElement) => void;
	}
	let { small, full, alt, isCopy = false, stage = $bindable('coming'), onhere }: Props = $props();

	/** `stage` belongs to the next picture then, and this one's download may still report how it ended. */
	let gone = false;
	onMount(() => { stage = 'coming'; return () => { gone = true; }; });

	/** A link can have run out meanwhile. More new ones than this do not help. */
	const MOST_LINKS = 3;
	/** The address the picture itself came from. */
	let photo = $state<string | null>(null);
	let fetching = $state(false);
	/** What stood here did not load: nothing, until the picture itself is here. */
	let broken = $state(false);
	/** Width by height of a copy that is as large as copies get. It fills the frame, and so does the picture after it, as far as it has the pixels. */
	let fills = $state<number | null>(null);
	let most = $state<number | null>(null);
	let shown = $state<HTMLImageElement>();

	function came(event: Event): void {
		if (gone) return;
		const image = event.currentTarget as HTMLImageElement;
		const { naturalWidth: width, naturalHeight: height } = image;
		const edge = Math.max(width, height);
		// Larger than the copies Wabi makes: it is the picture itself, which has no copy.
		if (photo !== null || small === full || (edge > SMALL_EDGE && !isCopy)) { most = width || null; stage = 'here'; onhere?.(image); return; }
		if (edge >= SMALL_EDGE) fills = width / height;
		fetching = true;
	}

	function lost(): void {
		if (gone) return;
		if (photo !== null || small === full) stage = 'failed';
		// Back to the small one, and Retry asks for the picture anew.
		if (photo !== null) photo = most = null;
		else broken = fetching = true;
	}

	$effect(() => {
		if (stage !== 'coming' || !fetching || photo !== null) return;
		const image = new Image();
		let left = false, links = 0;
		const failed = () => { if (!left) stage = 'failed'; };
		image.onload = () => { photo = image.src; };
		image.onerror = () => {
			if (links++ >= MOST_LINKS) return failed();
			replacementUrl(image.src).then((next) => { if (left) return; if (next) image.src = next; else failed(); }, failed);
		};
		signedUploadUrl(full).then((address) => { if (!left) image.src = address; }, failed);
		return () => { left = true; image.onload = image.onerror = null; if (!image.complete) image.src = ''; };
	});
	// Out of the page it would go on loading.
	$effect(() => {
		const image = shown;
		return () => { if (image && !image.complete) image.src = ''; };
	});
</script>

{#if photo !== null || !broken}
	<img
		bind:this={shown}
		src={photo ?? small}
		{alt}
		style:width={fills ? `min(100cqw, calc(100cqh * ${fills})${most ? `, ${most}px` : ''})` : null}
		onload={came}
		onerror={lost}
	/>
{/if}

<style>
	img { display: block; max-width: 100cqw; max-height: 100cqh; object-fit: contain; }
</style>
