<script lang="ts">
	import { confirmAction, splitQuestion } from '$lib/confirm';
	import { steamLaunchUrl } from '$lib/games/model';
	import { canLaunchSteam } from '$lib/desktopEmbeds';
	import { _ } from '$lib/i18n';

	let { messageText = '' }: { messageText?: string } = $props();
	const keys = $derived([...new Set([...messageText.matchAll(/(?:^|[\s(<])steam:\/\/run\/([1-9][0-9]{0,9})(?=$|[\s)>.,!?])/g)].map((match) => `steam:${match[1]}`).filter((key) => steamLaunchUrl(key)))].slice(0, 8));

	async function launch(key: string) {
		const url = steamLaunchUrl(key);
		if (url && (await confirmAction({ ...splitQuestion($_('games_ws.confirm_launch')), confirm: $_('ask.launch'), cancel: $_('common.cancel') }))) window.location.href = url;
	}
</script>

{#if keys.length && canLaunchSteam()}
	<div class="steam-join-row">
		{#each keys as key (key)}<button type="button" class="w-btn w-btn--sm steam-join-button" onclick={() => void launch(key)} title={$_('ask.launch_note')}>{$_('ask.launch')}</button>{/each}
	</div>
{/if}

<style>
	.steam-join-row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 6px; }
</style>
