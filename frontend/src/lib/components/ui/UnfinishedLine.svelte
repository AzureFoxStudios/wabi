<!-- Something this person began in this place and has not sent: go on with it, copy it, or throw it away. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { confirmAction } from '$lib/confirm';
	import Notice from './Notice.svelte';
	import { copyToClipboard } from '$lib/shareToChannel';
	import { showToast } from '$lib/toast';
	let { title = '', line, text, onopen, ondiscard }: {
		title?: string;
		/** Instead of "Not sent yet", for what is only saved. */
		line?: string;
		/** All of it. What it belongs to can be gone by now, and then this is the only way to get at it. */
		text: string;
		onopen: () => void; ondiscard: () => void;
	} = $props();
	async function copy(): Promise<void> {
		try { await copyToClipboard(text); showToast($_('thing_menu.text_copied')); }
		catch { showToast($_('thing_menu.copy_failed'), 'error'); }
	}
	async function discard(): Promise<void> {
		if (await confirmAction({ title: $_('drafts.discard_title'), body: $_('drafts.discard_body'), confirm: $_('common.discard'), danger: true })) ondiscard();
	}
</script>

<div class="unfinished">
	<Notice tone="info" icon="pencil" title={line ?? (title ? $_('drafts.waiting', { values: { title } }) : $_('drafts.waiting_untitled'))}>
		{#snippet actions()}
			<button type="button" class="w-btn w-btn--sm" onclick={onopen}>{$_('drafts.go_on')}</button>
			{#if text}<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={() => void copy()}>{$_('thing_menu.copy_text')}</button>{/if}
			<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={() => void discard()}>{$_('common.discard')}</button>
		{/snippet}
	</Notice>
</div>

<style>
	.unfinished { margin: 8px 0; }
</style>
