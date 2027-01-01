<!-- This person's own line is too weak for the pictures of the others: why there are none, and a button to try it all the same. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { showPicturesAgain } from '$lib/callingWabidb';
	import { wabidbPictureTrouble } from '$lib/pictureTrouble';
	import Icon from './ui/Icon.svelte';

	/** `callId` as in callSessionManager. `straight`: pictures (as in videoStreamKey) that come straight from the other computer,
	 *  so they are there however weak the way through the server is. The Calls page gives none: it shows only what comes through the server. */
	let { callId, straight = [] }: { callId: string; straight?: string[] } = $props();
	const own = $derived($wabidbPictureTrouble.get(callId));
	const away = $derived(own?.has('own:pictures') ? 'calls.pictures_away' : own?.has('own:sound') ? 'calls.screen_sound_away' : own?.has('own:cameras') ? 'calls.cameras_away' : null);
	/** What this line leaves out: every picture, or only the cameras. A shared screen that stays can have a trouble of its own, from the line of whoever shares it. */
	const leftOut = $derived([...(own?.keys() ?? [])].filter((key) => !key.startsWith('own:') && (own?.has('own:pictures') || key.endsWith(':camera'))));
	const missing = $derived(own?.has('own:sound') || leftOut.some((key) => !straight.includes(key)));
	const words = $derived(!away || !straight.length ? away : missing ? 'calls.some_away' : null);
</script>

<!-- A status that comes together with its words is not read out by most screen readers. This one is always there. -->
<span class="sr-only" role="status">{words ? $_(words) : ''}</span>
{#if words}
	<div class="weak-line">
		<p aria-hidden="true"><Icon name="signal" size={14} /><span>{$_(words)}</span></p>
		<button type="button" class="w-btn w-btn--sm" onclick={() => showPicturesAgain(callId)}>{$_(own?.has('own:sound') || words === 'calls.some_away' ? 'calls.all_back' : 'calls.pictures_back')}</button>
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
