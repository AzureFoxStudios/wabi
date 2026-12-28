<script lang="ts">
	import { _ } from '$lib/i18n';
	import { pasteTable } from '$lib/tablePaste';

	/** Initial text when entering edit mode */
	export let editText: string;
	/** Receives the final draft so parent does not need two-way bind through rest-props */
	export let onSave: (text: string) => void;
	export let onCancel: () => void;

	// Local draft — never relies on bind:editText through MessageItem rest props.
	// Only reseed when the parent hands us a new seed (different message / reopen).
	let draft = editText;
	let lastSeed = editText;
	$: if (editText !== lastSeed) {
		lastSeed = editText;
		draft = editText;
	}

	/** The key or menu that opened this has the focus, and the row may stand half under the message box. */
	function begin(field: HTMLTextAreaElement) {
		requestAnimationFrame(() => {
			field.focus({ preventScroll: true });
			field.setSelectionRange(field.value.length, field.value.length);
			field.closest('.edit-mode')?.scrollIntoView({ block: 'nearest' });
		});
	}

	function commit() {
		const next = draft.trim();
		if (!next) return;
		onSave(next);
	}
</script>

<!-- Drawn by stream.css, with the rest of the message. -->
<div class="edit-mode">
	<textarea
		bind:value={draft}
		class="edit-textarea"
		rows="3"
		use:begin
		on:paste={pasteTable}
		on:keydown={(e) => {
			if (e.key === 'Enter' && !e.shiftKey) {
				e.preventDefault();
				commit();
			} else if (e.key === 'Escape') {
				e.preventDefault();
				onCancel();
			}
		}}
	></textarea>
	<div class="edit-actions">
		<button type="button" class="edit-cancel" on:click={onCancel}>{$_('common.cancel')}</button>
		<button type="button" class="edit-save" on:click={commit}>{$_('common.save')}</button>
	</div>
</div>
