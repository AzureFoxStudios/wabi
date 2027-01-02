<!--
	On Windows: Discord waits for the microphone or the camera, and Wabi asks. It stands over Discord's page and over
	Wabi's own, because somebody may have gone back while a call was starting. The keyboard stays where it is.
-->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { answerDiscord, type DiscordDevice } from '$lib/discord/discordPage';
	import Notice from './ui/Notice.svelte';

	let { device }: { device: DiscordDevice } = $props();

	// It can come up under a hand that is pressing something else, so the first moment counts for nothing.
	let since = Infinity;
	$effect(() => {
		void device;
		since = performance.now();
	});
	function answer(allow: boolean): void {
		if (performance.now() - since > 700) answerDiscord(device, allow);
	}
</script>

<div class="discord-asks">
	<Notice tone="info" icon={device === 'audio' ? 'mic' : 'video'} title={$_(device === 'audio' ? 'discord_page.wants_microphone' : 'discord_page.wants_camera')}>
		{#snippet actions()}
			<button type="button" class="w-btn w-btn--primary w-btn--sm" onclick={() => answer(true)}>{$_('discord_page.allow')}</button>
			<button type="button" class="w-btn w-btn--sm" onclick={() => answer(false)}>{$_('discord_page.not_now')}</button>
		{/snippet}
	</Notice>
</div>

<style>
	.discord-asks {
		position: fixed;
		z-index: var(--z-toast);
		top: 104px;
		left: 50%;
		width: min(480px, calc(100vw - 32px));
		transform: translateX(-50%);
		border-radius: var(--radius-lg);
		background: var(--w-raise);
		box-shadow: var(--w-shadow);
	}
</style>
