<script lang="ts">
	/** View, and later Stop, for a screen in a LiveKit room: it is downloaded only for somebody who wants to see it. */
	import { hideLivekitScreenShare, viewLivekitScreenShare } from '$lib/callingLivekit';
	import { _ } from '$lib/i18n';
	import type { LivekitShare } from '$lib/livekitShare';

	let { share }: { share: LivekitShare } = $props();
	const coming = $derived(share.state === 'coming');
</script>

{#if share.state !== 'open'}
	<div class="gate" role="group" aria-label={$_('video_sink.available')}>
		<strong>{coming ? $_('video_sink.connecting') : $_('video_sink.available')}</strong>
		<span>{coming ? $_('video_sink.waiting') : $_('video_sink.not_downloaded')}</span>
		<button type="button" class="w-btn" disabled={coming || !share.owner} onclick={() => viewLivekitScreenShare(share.owner)}>{$_('video_sink.view')}</button>
	</div>
{:else}
	<button type="button" class="w-btn w-btn--sm stop" onclick={() => hideLivekitScreenShare(share.owner)} title={$_('video_sink.stop_title')}>{$_('video_sink.stop')}</button>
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
	/* On a tile of a call (CallTiles.svelte), whose size the container queries ask for. A press beside the key is a press on the tile. */
	:global(.call-tiles) .gate {
		position: absolute;
		z-index: 2;
		inset: 0;
		min-height: 0;
		padding: 8px 8px 30px;
		pointer-events: none;
	}
	:global(.call-tiles) .gate .w-btn {
		pointer-events: auto;
	}
	/* Beside the dots; a finger has none. */
	:global(.call-tiles) .stop {
		right: 44px;
	}
	@media (hover: none) {
		:global(.call-tiles) .stop {
			right: 8px;
		}
	}
	@container (max-height: 190px) or (max-width: 200px) {
		:global(.call-tiles) .gate span {
			display: none;
		}
	}
	@container (max-height: 130px) or (max-width: 130px) {
		:global(.call-tiles) .gate {
			padding: 2px;
		}
		:global(.call-tiles) .gate strong {
			display: none;
		}
		:global(.call-tiles) .gate .w-btn {
			margin: 0;
		}
	}
</style>
