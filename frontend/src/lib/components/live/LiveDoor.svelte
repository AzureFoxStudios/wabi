<!-- The door of a room set to Live: its name, what it promises and the one thing to do. Behind it is the ordinary chat. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import type { Channel } from '$lib/socket';

	let { channel, onEnter }: { channel: Channel; onEnter: () => void } = $props();
	const about = $derived(channel.topic || channel.description);
</script>

<div class="live-door">
	<h2>{channel.name}</h2>
	{#if about}<p class="live-topic">{about}</p>{/if}
	<p>{$_('live.promise')}</p>
	<div class="live-door__act">
		<button type="button" class="w-btn w-btn--primary" onclick={onEnter}>{$_('live.join')}</button>
	</div>
</div>

<style>
	.live-door {
		display: grid;
		align-content: center;
		gap: 12px;
		box-sizing: border-box;
		max-width: 560px;
		height: 100%;
		margin-inline: auto;
		padding: 32px var(--w-gutter);
	}
	.live-door h2 {
		margin: 0;
		font: var(--w-t-display);
		overflow-wrap: anywhere;
	}
	.live-door p {
		margin: 0;
		color: var(--w-mute);
		font: var(--w-t-read);
	}
	.live-door .live-topic {
		color: var(--w-text);
	}
	.live-door__act {
		margin-top: 12px;
	}
</style>
