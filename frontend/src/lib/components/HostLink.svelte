<script lang="ts">
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import Icon from './ui/Icon.svelte';
	import { canUseDesktopHosting, hostCommand, type HostStatus } from '$lib/desktopHosting';
	/** As a button it says what it is good for: making a place, as long as there is none here. */
	let { button = false }: { button?: boolean } = $props();
	let available = $state(false);
	let hasOne = $state(false);
	onMount(() => {
		let active = true;
		void canUseDesktopHosting().then(async value => {
			if (value && button) hasOne = await hostCommand<HostStatus>('host_status').then(host => !!host?.hasCommunity, () => false);
			if (active) available = value;
		});
		return () => { active = false; };
	});
</script>

{#if available}
	{#if button}
		<a href="/host" class="w-btn"><Icon name={hasOne ? 'server' : 'plus'} size={16} />{$_(hasOne ? 'desktop.my_places' : 'desktop.make_place')}</a>
	{:else}
		<a href="/host" class="hosting-link">{$_('desktop.host_link')}<Icon name="chevRight" size={14} /></a>
	{/if}
{/if}

<style>
	.hosting-link { display: inline-flex; align-items: center; gap: 4px; min-height: 44px; color: var(--w-mute); font: var(--w-t-small); text-decoration: none; }
	.hosting-link:hover { color: var(--w-text); }
	.hosting-link:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 4px; border-radius: var(--radius-sm); }
</style>
