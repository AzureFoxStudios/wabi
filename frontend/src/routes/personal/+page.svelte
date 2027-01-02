<script lang="ts">
	import { _ } from '$lib/i18n';
	import { onMount } from 'svelte';
	import { get } from 'svelte/store';
	import PlannerWorkspace from '$lib/components/business/PlannerWorkspace.svelte';
	import { flushBusinessStorage, plannerStorage } from '$lib/business/deviceStorage';
	import { initializeTheme } from '$lib/theme/initTheme';
	import { isDesktopTauri } from '$lib/tauri-platform';
	import { homePath } from '$lib/place';
	let desktop = $state(false);
	onMount(() => { desktop = isDesktopTauri(); void initializeTheme(false); });
	async function leave() {
		if (!get(plannerStorage).dirty || await flushBusinessStorage()) window.location.assign(homePath());
	}
</script>

<svelte:head><title>{$_('personal_page.title')}</title><meta name="robots" content="noindex" /></svelte:head>
<main class="personal-shell">
	<header class="personal-header">
		<div><p class="w-kicker">{$_('personal_page.eyebrow')}</p><h1>{$_('personal_page.heading')}</h1><p>{$_('personal_page.intro')}</p></div>
		<button type="button" class="w-btn" onclick={leave}>{$_('personal_page.communities')}</button>
	</header>
	<p class="personal-policy">{desktop ? $_('personal_page.stored_app') : $_('personal_page.stored_browser')} {$_('personal_page.sharing_off')}</p>
	<section class="personal-content"><PlannerWorkspace /></section>
</main>
<style>
	.personal-shell { display: flex; flex-direction: column; height: calc(100dvh - var(--desktop-titlebar-height, 0px)); min-height: 0; background: var(--w-bg); color: var(--w-text); }
	.personal-header { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 16px var(--w-gutter); border-bottom: var(--w-bw) solid var(--w-line); }
	h1, p { margin: 0; }
	h1 { font: var(--w-t-title); }
	.personal-header p:last-child, .personal-policy { color: var(--w-mute); font: var(--w-t-small); }
	.personal-policy { padding: 8px var(--w-gutter); border-bottom: var(--w-bw) solid var(--w-line); }
	.personal-content { flex: 1; min-height: 0; }
	@media (max-width: 600px) { .personal-header { align-items: flex-start; } }
</style>
