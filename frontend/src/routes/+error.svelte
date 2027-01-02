<script lang="ts">
	// For an address that leads nowhere, or a page whose files got lost: there is no layout around it then. Every
	// page loads this file, so the page itself comes only when it is needed.
	import { onMount, tick } from 'svelte';
	import { page } from '$app/stores';
	import { addDoorWords, initI18n } from '$lib/i18n';

	initI18n();
	const shown = Promise.all([import('./(app)/+error.svelte'), import('$lib/i18n/door/en'), import('../styles/light.css')])
		.then(([{ default: ErrorPage }, { default: words }]) => { addDoorWords(words); return ErrorPage; });
	// The start screen stays until there is something to see, or until it is clear that these files are lost too.
	onMount(() => { void shown.catch(() => {}).then(tick).then(() => window.dispatchEvent(new CustomEvent('wabi:boot-hide', { detail: { failed: true } }))); });
</script>

<!-- Links load anew: what opens next has sheets of its own, and these would come before or after them by chance. -->
<div style="display: contents" data-sveltekit-reload>{#await shown then ErrorPage}<ErrorPage />{:catch}<h1>{$page.status}</h1><a href="/">Wabi</a>{/await}</div>
