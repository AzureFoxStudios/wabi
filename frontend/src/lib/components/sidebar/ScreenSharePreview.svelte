<script lang="ts">
 import { _ } from '$lib/i18n';
 import { screenShares, localScreenStream, localScreenShareSessionId } from '$lib/callingStateStores';
 import { wabidbPictureTrouble } from '$lib/pictureTrouble';
 import { wabidbRemoteVideoSessions } from '$lib/wabidbVideoLane';
 import { nothingToSee, PICTURE_WORDS } from '$lib/callingVideoState';
 import { callSessions } from '$lib/callSessionManager';
 import { portal } from '$lib/actions/portal';
 import VideoSink from '../VideoSink.svelte';
 export let channelId: string;
 export let userId: string;
 export let username: string;
 export let announced = false;
 export let self = false;
 let open = false;
 let button: HTMLButtonElement;
 let left = 0, top = 0;
 $: session = [...$callSessions.values()].find(session => session.channelId === channelId);
 $: sessionId = session?.id || channelId;
 $: stream = self && $localScreenShareSessionId === sessionId ? $localScreenStream : $wabidbRemoteVideoSessions.get(sessionId)?.get(`${userId}:screen`) || $screenShares.find(share => share.userId === userId && share.channelId === channelId)?.stream || null;
 $: trouble = $wabidbPictureTrouble.get(sessionId)?.get(self ? 'own:screen' : `${userId}:screen`);
 $: live = announced || Boolean(stream);
 function show() {
  const rect = button.getBoundingClientRect();
  left = Math.max(12, Math.min(rect.right + 8, window.innerWidth - 332));
  top = Math.max(12, Math.min(rect.top, window.innerHeight - 250)); open = true;
 }
</script>

{#if live}
	<button bind:this={button} type="button" class="live-tag" aria-label={$_('share_preview.sharing', { values: { name: username } })} aria-expanded={open} on:mouseenter={show} on:mouseleave={() => (open = false)} on:focus={show} on:blur={() => (open = false)} on:click={() => (open ? (open = false) : show())} on:keydown={(event) => { if (event.key === 'Escape') open = false; }}>{$_('share_preview.live')}</button>
	{#if open}
		<div use:portal class="preview" style:left={`${left}px`} style:top={`${top}px`} role="tooltip">
			<strong>{$_('share_preview.title', { values: { name: username } })}</strong>
			{#if stream && !nothingToSee(trouble)}<div class="screen"><VideoSink {stream} /></div>{:else if !trouble}<p>{$_('share_preview.join')}</p>{/if}
			{#if trouble}<p>{$_(PICTURE_WORDS[trouble])}</p>{/if}
			<small>{$_('share_preview.muted')}</small>
		</div>
	{/if}
{/if}

<style>
	.live-tag {
		height: 18px;
		padding: 0 6px;
		border: var(--w-bw) solid color-mix(in srgb, var(--w-danger) 55%, transparent);
		border-radius: var(--radius-sm);
		background: none;
		color: var(--w-danger);
		font: var(--w-t-label-sm);
		cursor: pointer;
	}
	.live-tag:hover {
		background: color-mix(in srgb, var(--w-danger) 12%, transparent);
	}
	.preview {
		position: fixed;
		z-index: 1600;
		display: grid;
		gap: 8px;
		box-sizing: border-box;
		width: min(320px, calc(100vw - 24px));
		padding: 12px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-lg);
		background: var(--w-bg2);
		box-shadow: var(--w-shadow);
		color: var(--w-text);
		font: var(--w-t-label);
		pointer-events: none;
	}
	.screen {
		aspect-ratio: 16 / 9;
		overflow: hidden;
		border-radius: var(--radius-sm);
		background: var(--w-sink);
	}
	.screen :global(video) {
		width: 100%;
		height: 100%;
		object-fit: contain;
	}
	p,
	small {
		margin: 0;
		color: var(--w-mute);
		font: var(--w-t-caption);
	}
</style>
