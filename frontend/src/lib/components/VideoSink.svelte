<script lang="ts">
	/** Attaches a MediaStream to a <video> element (srcObject needs a
	 * property assignment — Svelte attributes don't cover it). LiveKit screen
	 * publications may deliberately arrive here as zero-track placeholders so
	 * the UI can offer View without subscribing to any screen bytes. */
	import { hideLivekitScreenShare, viewLivekitScreenShare } from '$lib/callingLivekit';
	import { _ } from '$lib/i18n';

	let { stream, muted = true, mirror = false }: { stream: MediaStream; muted?: boolean; mirror?: boolean } = $props();

	type TaggedShareStream = MediaStream & {
		__wabiLivekitShare?: true;
		__wabiLivekitShareOwnerId?: string;
		__wabiLivekitSharePending?: boolean;
		__wabiLivekitShareViewing?: boolean;
	};

	let el: HTMLVideoElement | undefined = $state();
	let tagged = $derived(stream as TaggedShareStream);
	let isLivekitShare = $derived(tagged.__wabiLivekitShare === true);
	let ownerId = $derived(tagged.__wabiLivekitShareOwnerId ?? '');
	let pending = $derived(isLivekitShare && tagged.__wabiLivekitSharePending === true);
	let viewing = $derived(isLivekitShare && tagged.__wabiLivekitShareViewing === true);

	$effect(() => {
		if (!el || pending) return;
		if (el.srcObject !== stream) el.srcObject = stream; // setting it again restarts the video
		el.muted = muted;
		void el.play().catch(() => undefined);
	});
</script>

{#if pending}
	<div class="gate" role="group" aria-label={$_('video_sink.available')}>
		<strong>{viewing ? $_('video_sink.connecting') : $_('video_sink.available')}</strong>
		<span>{viewing ? $_('video_sink.waiting') : $_('video_sink.not_downloaded')}</span>
		<button type="button" class="w-btn" disabled={viewing || !ownerId} onclick={() => ownerId && viewLivekitScreenShare(ownerId)}>{$_('video_sink.view')}</button>
	</div>
{:else}
	<video bind:this={el} playsinline autoplay class:mirror></video>
	{#if isLivekitShare}
		<button type="button" class="w-btn w-btn--sm stop" onclick={() => ownerId && hideLivekitScreenShare(ownerId)} title={$_('video_sink.stop_title')}>{$_('video_sink.stop')}</button>
	{/if}
{/if}

<style>
	.gate {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 6px;
		box-sizing: border-box;
		width: 100%;
		height: 100%;
		min-height: 144px;
		padding: 16px;
		text-align: center;
	}
	.gate strong {
		font: var(--w-t-label);
	}
	.gate span {
		max-width: 40ch;
		color: var(--w-mute);
		font: var(--w-t-caption);
	}
	.gate .w-btn {
		margin-top: 8px;
	}
	.stop {
		position: absolute;
		z-index: 2;
		top: 8px;
		right: 8px;
		background: var(--w-bg);
	}
	.mirror {
		transform: scaleX(-1);
	}
</style>
