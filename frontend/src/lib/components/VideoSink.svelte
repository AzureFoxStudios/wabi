<script lang="ts">
	/** Attaches a MediaStream to a <video> element (srcObject needs a
	 * property assignment — Svelte attributes don't cover it). LiveKit screen
	 * publications may deliberately arrive here as zero-track placeholders so
	 * the UI can offer View without subscribing to any screen bytes. */
	import { livekitShareOf } from '$lib/livekitShare';
	import { putStream } from '$lib/mediaStreamBinding';
	import LivekitShareGate from './LivekitShareGate.svelte';

	let { stream, muted = true, mirror = false }: { stream: MediaStream; muted?: boolean; mirror?: boolean } = $props();

	let el: HTMLVideoElement | undefined = $state();
	let share = $derived(livekitShareOf(stream));
	let pending = $derived(share !== null && share.state !== 'open');

	$effect(() => {
		if (!el || pending) return;
		putStream(el, stream);
		void el.play().catch(() => undefined);
	});
</script>

{#if !pending}<video bind:this={el} playsinline autoplay {muted} class:mirror></video>{/if}
{#if share}<LivekitShareGate {share} />{/if}

<style>
	.mirror {
		transform: scaleX(-1);
	}
</style>
