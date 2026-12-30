<!-- Title and caption of a work of one's own. What was typed stays until the server has it. -->
<script lang="ts">
	import { onDestroy } from 'svelte';
	import { closeOnBack } from '$lib/actions/closeOnBack';
	import { _ } from '$lib/i18n';
	import { toast } from '$lib/toast';
	import { MediaAlbumApiError } from '$lib/api/albums';
	import BaseModal from './BaseModal.svelte';
	import Notice from './ui/Notice.svelte';

	interface Props {
		title: string;
		caption: string;
		/** Throws when it was not saved. */
		save: (title: string, caption: string) => Promise<void>;
		onclose: () => void;
	}
	let { title, caption, save, onclose }: Props = $props();
	const id = $props.id();
	let newTitle = $state((() => title)());
	let newCaption = $state((() => caption)());
	let saving = $state(false);
	let fault = $state<{ title: string; error: unknown } | null>(null);
	/** Closed while it was still saving. The answer may close nothing that was opened since. */
	let gone = false;
	onDestroy(() => { gone = true; });

	async function submit(event: SubmitEvent): Promise<void> {
		event.preventDefault();
		if (saving || !newTitle.trim()) return;
		// After a try whose answer got lost nobody knows what the server has.
		if (!fault && newTitle.trim() === title && newCaption.trim() === caption) return onclose();
		saving = true;
		fault = null;
		try {
			await save(newTitle.trim(), newCaption.trim());
			if (!gone) onclose();
		} catch (error) {
			if (gone) {
				console.error('[gallery] title and caption were not saved', error);
				toast($_('gallery.words_failed_closed'), { tone: 'error' });
				return;
			}
			const status = error instanceof MediaAlbumApiError ? error.status : 0;
			// An older server knows no such address, and says "not_found" about that.
			const removed = status === 404 && (error as Error).message !== 'not_found';
			fault = { title: $_(removed ? 'gallery.words_gone' : status === 403 ? 'gallery.words_refused' : 'gallery.words_failed'), error };
		} finally {
			saving = false;
		}
	}
</script>

<BaseModal isOpen title={$_('gallery.edit_words')} size="sm" padded closeLabel={$_('common.close')} closeOnScrim={false} initialFocus={`#${id}-title`} onClose={onclose} overlayZIndex="calc(var(--z-lightbox, 12000) + 10)">
	<form {id} class="words" onsubmit={submit} use:closeOnBack={onclose}>
		<label for={`${id}-title`}>{$_('gallery.words_title')}</label>
		<input id={`${id}-title`} class="w-field" type="text" autocomplete="off" required bind:value={newTitle} readonly={saving} />
		<label for={`${id}-caption`}>{$_('gallery.words_caption')}</label>
		<textarea id={`${id}-caption`} class="w-field" rows="4" bind:value={newCaption} readonly={saving}></textarea>
		{#if fault}<Notice title={fault.title} error={fault.error} />{/if}
	</form>
	<footer class="w-dialog__foot" slot="footer">
		<button type="button" class="w-btn w-btn--quiet" onclick={onclose}>{$_('common.cancel')}</button>
		<button type="submit" form={id} class="w-btn w-btn--primary" aria-busy={saving} disabled={saving || !newTitle.trim()}>{$_('common.save')}</button>
	</footer>
</BaseModal>

<style>
	.words { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; padding-bottom: 20px; }
	label { font: var(--w-t-label); }
	input + label { margin-top: 10px; }
	textarea { font: var(--w-t-ui); resize: vertical; }
	.words > :global(.w-notice) { margin-top: 10px; }
</style>
