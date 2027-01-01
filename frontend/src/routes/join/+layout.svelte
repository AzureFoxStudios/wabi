<script lang="ts">
	// An invitation opens on a phone with one bar of signal. So it has a layout of its own, without anything
	// of the app: what this file and the page import is all that somebody waits for.
	import '../../styles/light.css';
	import { onMount, type Component, type Snippet } from 'svelte';
	import { afterNavigate, beforeNavigate } from '$app/navigation';
	import { initI18n, loadAllMessages } from '$lib/i18n';
	import { injectNeutralBranding, isNeutralBrandingEnabled } from '$lib/components/loginHelpers';
	import { isDesktopTauri } from '$lib/tauri-platform';

	let { children }: { children: Snippet } = $props();
	/** The desktop app has no other way to move or close its window. It has these files with it. */
	let Titlebar = $state<Component | null>(null);

	initI18n(true);
	/** In the desktop app this opens from inside the app. Its sheets come after the app's then. */
	let fromApp = false;
	afterNavigate(({ type }) => {
		fromApp = type !== 'enter';
		// The start screen goes when the page is there.
		window.dispatchEvent(new CustomEvent('wabi:boot-hide', { detail: { failed: false } }));
	});
	// So the app loads anew, or it would look a little different until the next start.
	beforeNavigate(({ to, willUnload, cancel }) => {
		if (!fromApp || willUnload || !to) return;
		cancel();
		location.assign(to.url);
	});

	onMount(() => {
		injectNeutralBranding(isNeutralBrandingEnabled());
		if (isDesktopTauri()) void Promise.all([import('$lib/components/DesktopTitlebar.svelte'), loadAllMessages()]).then(([bar]) => { Titlebar = bar.default; });
	});
</script>

{#if Titlebar}<Titlebar />{/if}
<div class="app-content-layer">{@render children()}</div>

<style>
	.app-content-layer { position: relative; z-index: 1; }
</style>
