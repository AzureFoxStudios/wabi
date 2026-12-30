<!--
	Signed in, and the app itself is still on its way. This stood on the sign-in form before: on one
	bar of signal somebody who was signed in looked at it for almost a minute.
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import LoadLine from './ui/LoadLine.svelte';
	import Notice from './ui/Notice.svelte';

	/** What went wrong, when something did. */
	let { notice = '' }: { notice?: string } = $props();

	// A file can hang without ever failing. What has arrived is not loaded again.
	let long = $state(false);
	onMount(() => {
		const timer = setTimeout(() => (long = true), 90_000);
		return () => clearTimeout(timer);
	});
</script>

<main class="app-loading">
	<LoadLine active={!notice} label={$_('app_page.app_coming')} delay={0} class="app-loading__line" />
	<div class="app-loading__words" role="status">
		<h1>{$_('app_page.app_coming')}</h1>
		{#if notice}<Notice tone="warn" title={notice} />{:else}<p>{$_('app_page.app_coming_slow')}</p>{/if}
	</div>
	{#if long}<button type="button" class="w-btn" onclick={() => location.reload()}>{$_('app_page.app_coming_reload')}</button>{/if}
</main>

<style>
	.app-loading {
		display: grid;
		place-content: center;
		justify-items: center;
		gap: 20px;
		min-height: 100dvh;
		padding: 24px 16px;
		background: var(--w-bg);
		color: var(--w-text);
	}
	:global(.app-loading__line) { position: fixed; inset: env(safe-area-inset-top, 0) 0 auto; }
	.app-loading__words { display: grid; gap: 8px; max-width: 34ch; text-align: center; }
	h1 { margin: 0; font: 400 1.5rem/1.3 var(--w-serif); }
	p { margin: 0; color: var(--w-mute); line-height: 1.5; }
</style>
