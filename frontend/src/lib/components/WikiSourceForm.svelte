<script lang="ts">
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { sourceMarkdown } from '$lib/wikiEvidence';
	import Icon from './ui/Icon.svelte';

	let { oninsert, oncancel }: { oninsert: (markdown: string) => void; oncancel: () => void } = $props();
	let url = $state('');
	let label = $state('');
	let input: HTMLInputElement;
	let markdown = $derived(sourceMarkdown(label, url));
	onMount(() => input.focus());
</script>

<!-- Escape cancels the source entry without discarding the surrounding page draft. -->
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<form class="wiki-source-form" aria-label={$_('wiki.add_source')}
	onsubmit={(event) => { event.preventDefault(); if (markdown) oninsert(markdown); }}
	onkeydown={(event) => { if (event.key === 'Escape') { event.preventDefault(); oncancel(); } }}>
	<label class="w-field"><Icon name="link" size={16} />
		<input type="url" bind:this={input} aria-label={$_('wiki.source_address')} bind:value={url} placeholder="https://" required />
	</label>
	<label class="w-field">
		<input type="text" aria-label={$_('wiki.source_label')} placeholder={$_('wiki.source_label')} bind:value={label} maxlength="200" />
	</label>
	<div class="wiki-source-actions">
		<button type="button" class="w-btn w-btn--quiet" onclick={oncancel}>{$_('common.cancel')}</button>
		<button type="submit" class="w-btn" disabled={!markdown}>{$_('wiki.add_source')}</button>
	</div>
	{#if url && !markdown}<p role="status">{$_('wiki.source_invalid')}</p>{/if}
</form>
