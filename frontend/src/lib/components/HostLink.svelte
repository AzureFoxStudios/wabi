<script lang="ts">
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import Icon from './ui/Icon.svelte';
	import { canUseDesktopHosting } from '$lib/desktopHosting';
	let available = $state(false);
	onMount(() => {
		let active = true;
		void canUseDesktopHosting().then(value => { if (active) available = value; });
		return () => { active = false; };
	});
</script>

{#if available}
	<a href="/host" class="hosting-link">{$_('desktop.host_link')}<Icon name="chevRight" size={14} /></a>
{/if}

<style>
	.hosting-link { display: inline-flex; align-items: center; gap: 4px; min-height: 44px; color: var(--w-mute); font: var(--w-t-small); text-decoration: none; }
	.hosting-link:hover { color: var(--w-text); }
	.hosting-link:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 4px; border-radius: var(--radius-sm); }
</style>
