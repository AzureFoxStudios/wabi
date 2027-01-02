<script lang="ts">
	import TextSuggestions from '../TextSuggestions.svelte';
	let field: HTMLTextAreaElement | undefined;
	let suggestions: TextSuggestions | undefined;
	import { _ } from '$lib/i18n';
	import { rememberTypedEdit, typedEdit } from '$lib/messageEdits';
	import { pasteTable } from '$lib/tablePaste';

	export let messageId: string;
	/** Initial text when entering edit mode */
	export let editText: string;
	/** What cannot change in it, said before somebody tries. */
	export let note = '';
	/** Receives the final draft so parent does not need two-way bind through rest-props. It closes this form once the edit is on its way, and says so. */
	export let onSave: (text: string) => Promise<boolean>;
	export let onCancel: () => void;

	// Local draft — never relies on bind:editText through MessageItem rest props.
	// Only reseed when the parent hands us a new seed (different message / reopen).
	// The row can go and come back while somebody writes here: what they typed is still there then.
	let draft = typedEdit(messageId) ?? editText;
	let lastSeed = editText;
	$: if (editText !== lastSeed) {
		lastSeed = editText;
		draft = editText;
	}
	$: rememberTypedEdit(messageId, draft === editText ? null : draft);

	/** The key or menu that opened this has the focus, and the row may stand half under the message box. */
	function begin(field: HTMLTextAreaElement) {
		// Set the initial caret once on mount. A later frame can arrive during
		// the user's first select-all, move or replacement.
		field.focus({ preventScroll: true });
		field.setSelectionRange(field.value.length, field.value.length);
		const frame = requestAnimationFrame(() => {
			if (document.activeElement === field) field.closest('.edit-mode')?.scrollIntoView({ block: 'nearest' });
		});
		return { destroy: () => cancelAnimationFrame(frame) };
	}

	/** On its way. The words stand still meanwhile, or what is typed now would be gone when the form closes. */
	let saving = false;
	async function commit() {
		const next = draft.trim();
		if (!next || saving) return;
		saving = true;
		try { if (await onSave(next)) rememberTypedEdit(messageId, null); } finally { saving = false; }
	}
	function cancel() {
		rememberTypedEdit(messageId, null);
		onCancel();
	}
</script>

<!-- Drawn by stream.css, with the rest of the message. -->
<div class="edit-mode">
	<textarea
		bind:this={field}
		bind:value={draft}
		on:input={event => { if (!(event instanceof InputEvent && event.isComposing)) suggestions?.update(); }}
		on:compositionend={() => suggestions?.update()}
		class="edit-textarea"
		aria-label={$_('context_menu.edit_message')}
		rows="3"
		readonly={saving}
		use:begin
		on:paste={pasteTable}
		on:keydown={(e) => {
			if (e.isComposing || e.keyCode === 229 || suggestions?.handleKey(e)) return;
			if (e.key === 'Enter' && !e.shiftKey) {
				e.preventDefault();
				commit();
			} else if (e.key === 'Escape') {
				e.preventDefault();
				if (!saving) cancel();
			}
		}}
	></textarea>
	<TextSuggestions {field} bind:this={suggestions} bind:value={draft} />
	{#if note}<p class="edit-note">{note}</p>{/if}
	<div class="edit-actions">
		<button type="button" class="edit-cancel" disabled={saving} on:click={cancel}>{$_('common.cancel')}</button>
		<button type="button" class="edit-save" aria-busy={saving} on:click={commit}>{$_('common.save')}</button>
	</div>
</div>
