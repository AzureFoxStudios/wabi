<!-- What stands between somebody and suggestions from their Steam account, and the button that gets past it. -->
<script lang="ts">
	import Icon from '$lib/components/ui/Icon.svelte';
	import { openGames } from '$lib/games/navigation';
	import { steamLibrary } from '$lib/games/steamLibrary.svelte';
	import { _ } from '$lib/i18n';
	import { currentUser } from '$lib/presenceIdentity';

	let { linked, text }: { linked: boolean; /** What connecting is good for here. */ text: string } = $props();
	const staff = $derived(['owner', 'admin'].includes($currentUser?.highestRole ?? ''));
	const can = $derived(steamLibrary.can);
</script>

{#if can?.linking && !linked}
	<div class="pp-steam"><p>{text}</p><button type="button" class="w-btn w-btn--sm" onclick={() => openGames({ tab: 'steam' })}><Icon name="link" size={14} />{$_('gpick.link_button')}</button></div>
{:else if linked && steamLibrary.state === 'loading'}
	<p class="pp-quiet" role="status">{$_('gpick.library_loading')}</p>
{:else if linked && steamLibrary.state === 'hidden'}
	<p class="pp-quiet">{$_('gpick.library_hidden')}</p>
{:else if linked && steamLibrary.state === 'failed'}
	<p class="pp-quiet">{$_('gpick.library_failed')}</p>
{:else if can && !can.enabled && staff}
	<div class="pp-steam"><p>{$_('gpick.steam_off')}</p><button type="button" class="w-btn w-btn--sm" onclick={() => window.dispatchEvent(new CustomEvent('wabi:open-settings', { detail: { tab: 'addons' } }))}>{$_('gpick.steam_off_button')}</button></div>
{/if}
