<!-- Why you cannot speak (or hear) in this voice room; nothing at all when you can. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import Icon from './ui/Icon.svelte';
	import { voiceAdmissions } from '$lib/voiceAdmissionState';
	import { voiceRestrictionText } from '$lib/voiceRestrictionText';

	let { channelId }: { channelId: string } = $props();
	const text = $derived(voiceRestrictionText(channelId, $voiceAdmissions[channelId], $_));
</script>

{#if text}
	<p class="voice-why" role="status"><Icon name="micOff" size={14} /><span>{text}</span></p>
{/if}

<style>
	.voice-why {
		display: flex;
		align-items: flex-start;
		gap: 6px;
		margin: 0;
		padding: 4px 0;
		color: var(--w-text);
		font: var(--w-t-small);
		overflow-wrap: anywhere;
	}
	.voice-why :global(svg) {
		flex: none;
		margin-top: 2px;
		color: var(--w-mute);
	}
</style>
