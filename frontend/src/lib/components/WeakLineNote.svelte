<!-- This person's own line is too weak for the pictures of the others: why there are none, and a button to try it all the same. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { showPicturesAgain } from '$lib/callingWabidb';
	import { wabidbPictureTrouble } from '$lib/wabidbVideoLane';
	import Icon from './ui/Icon.svelte';

	/** `callId` as in callSessionManager. */
	let { callId }: { callId: string } = $props();
	const view = $derived($wabidbPictureTrouble.get(callId)?.get('own:view'));
</script>

{#if view}
	<div class="weak-line">
		<p role="status"><Icon name="signal" size={14} /><span>{$_(view === 'off' ? 'calls.pictures_away' : 'calls.cameras_away')}</span></p>
		<button type="button" class="w-btn w-btn--sm" onclick={() => showPicturesAgain(callId)}>{$_('calls.pictures_back')}</button>
	</div>
{/if}

<style>
	.weak-line {
		display: flex;
		flex: none;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px 12px;
		padding: 4px 0 8px;
	}
	.weak-line p {
		display: flex;
		flex: 0 1 auto;
		align-items: flex-start;
		gap: 6px;
		min-width: 0;
		margin: 0;
		color: var(--w-text);
		font: var(--w-t-small);
	}
	.weak-line p :global(svg) {
		flex: none;
		margin-top: 2px;
		color: var(--w-mute);
	}
	@media (max-width: 768px), (pointer: coarse) {
		.weak-line .w-btn {
			height: 44px;
		}
	}
</style>
