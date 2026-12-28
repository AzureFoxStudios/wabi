<script lang="ts">
	/** Desktop app: new game screenshots go into the album that is open. */
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import {
		chooseScreenshotFolder, screenshotFolderChanged, screenshotFolders, screenshotState, sendScreenshotsTo,
		stopSendingScreenshots, useScreenshotFolder, type ScreenshotFolders
	} from '$lib/gameScreenshotPipe';
	import { getServerUrl } from '$lib/serverUrl';
	import Notice from '../ui/Notice.svelte';

	let { channelId, conversation, albumId, albumName }: { channelId: string; conversation: boolean; albumId: number; albumName: string } = $props();

	let folders = $state<ScreenshotFolders>({ chosen: null, found: [] });
	let failed = $state(false);
	let choosing = $state(false);
	const target = $derived($screenshotState.target);
	const here = $derived(!!target && target.albumId === albumId && target.server === getServerUrl());
	let open = $state(false);
	// Shown at once for the album that gets them; what the person opens stays open.
	$effect(() => { if (here) open = true; });
	const others = $derived(folders.found.filter((one) => one.path !== folders.chosen));

	async function pick(ask: () => Promise<string | null>) {
		choosing = true;
		failed = false;
		try {
			const path = await ask();
			if (path && path !== folders.chosen) {
				folders = { ...folders, chosen: path };
				screenshotFolderChanged();
			}
		} catch (error) {
			console.warn('[game screenshots] the folder was not taken', error);
			failed = true;
		} finally {
			choosing = false;
		}
	}

	onMount(() => {
		void screenshotFolders().then((all) => (folders = all), () => (failed = true));
	});
</script>

<details class="screenshots" bind:open data-testid="game-screenshots">
	<summary>{$_('ssp.title')}</summary>
	<p>{$_('ssp.hint')}</p>
	<p class="screenshots__folder">{folders.chosen ? $_('ssp.folder', { values: { path: folders.chosen } }) : $_('ssp.no_folder')}</p>
	<div class="screenshots__row">
		<button type="button" class="w-btn w-btn--sm" disabled={choosing} onclick={() => void pick(chooseScreenshotFolder)}>{$_('ssp.choose')}</button>
		{#each others as one (one.path)}
			<button type="button" class="w-btn w-btn--sm w-btn--quiet" title={one.path} disabled={choosing} onclick={() => void pick(() => useScreenshotFolder(one.path))}>{$_('ssp.use', { values: { game: one.game } })}</button>
		{/each}
	</div>
	{#if failed}<Notice title={$_('ssp.folder_failed')} />{/if}
	{#if here}
		<p role="status">{$_('ssp.on', { values: { count: $screenshotState.sent } })}</p>
		{#if $screenshotState.problem}<Notice tone="warn" title={$_(`ssp.problem_${$screenshotState.problem}`)} />{/if}
		<div class="screenshots__row"><button type="button" class="w-btn w-btn--sm" onclick={stopSendingScreenshots}>{$_('ssp.stop')}</button></div>
	{:else}
		{#if target}<p>{$_('ssp.elsewhere', { values: { name: target.albumName } })}</p>{/if}
		<div class="screenshots__row"><button type="button" class="w-btn w-btn--sm w-btn--primary" disabled={!folders.chosen || choosing} onclick={() => sendScreenshotsTo({ channelId, conversation, albumId, albumName })}>{target ? $_('ssp.here_instead') : $_('ssp.start')}</button></div>
	{/if}
</details>

<style>
	.screenshots { color: var(--w-mute); font: var(--w-t-small); }
	.screenshots summary { cursor: pointer; color: var(--w-ink); }
	.screenshots p { margin: 8px 0; max-width: 60ch; }
	.screenshots__folder { overflow-wrap: anywhere; }
	.screenshots__row { display: flex; flex-wrap: wrap; gap: 8px; margin: 8px 0; }
</style>
