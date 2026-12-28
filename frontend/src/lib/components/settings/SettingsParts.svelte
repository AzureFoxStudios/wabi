<!-- The strip under a long page's name: its parts, and which one is open. -->
<script lang="ts">
	import { tick } from 'svelte';
	import { _ } from '$lib/i18n';
	import { openPartId, SETTINGS_PARTS, type SettingsTab } from './settingsFrame';
	import { openedParts, openPart } from './settingsParts';

	let { page, labelledby, onopen }: { page: SettingsTab; labelledby: string; onopen?: () => void } = $props();
	const parts = $derived(SETTINGS_PARTS[page] ?? []);
	const current = $derived(openPartId(page, $openedParts));
	let strip = $state<HTMLElement>();

	function open(part: string) {
		openPart(page, part);
		onopen?.();
	}

	/** Left and right open the neighbour, wrapping; Home and End jump. */
	async function keydown(event: KeyboardEvent) {
		const at = parts.findIndex((part) => part.id === current);
		const last = parts.length - 1;
		const next = { ArrowRight: at === last ? 0 : at + 1, ArrowLeft: at === 0 ? last : at - 1, Home: 0, End: last }[event.key];
		if (next === undefined) return;
		event.preventDefault();
		open(parts[next].id);
		await tick();
		strip?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
	}

	// On a phone the strip can be wider than the page: the open part is always in view.
	$effect(() => {
		void current;
		const tab = strip?.querySelector<HTMLElement>('[aria-selected="true"]');
		if (strip && tab) strip.scrollLeft = tab.offsetLeft - (strip.clientWidth - tab.offsetWidth) / 2;
	});
</script>

{#if parts.length}
	<div class="settings-parts" role="tablist" aria-labelledby={labelledby} tabindex="-1" bind:this={strip} onkeydown={keydown}>
		{#each parts as part (part.id)}
			<button
				type="button"
				class="settings-parts__tab"
				id="settings-parttab-{part.id}"
				role="tab"
				aria-selected={part.id === current}
				aria-controls="settings-part-{part.id}"
				tabindex={part.id === current ? 0 : -1}
				onclick={() => open(part.id)}>{$_(part.labelKey)}</button
			>
		{/each}
	</div>
{/if}
