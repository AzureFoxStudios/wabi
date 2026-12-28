<!-- A whole-field value provider for paths, folders and titles. Keep each host's
     validation, autocomplete label, change notifications and form submission. -->
<script lang="ts">
	import SuggestionList from './SuggestionList.svelte';
	import type { SuggestionRow } from './navigation';
	import { valueMatches } from './matching';

	let { field, choices = [], results, onselect, label, minimum = 1, limit = 12 }: {
		field?: HTMLInputElement;
		choices?: readonly string[];
		/** A directory may supply its own matches and select by id, including duplicate labels. */
		results?: readonly SuggestionRow[];
		onselect?: (key: string) => void;
		label: string;
		minimum?: number;
		limit?: number;
	} = $props();
	let request = $state<string>();
	let list = $state<SuggestionList>();
	const rows = $derived(request !== undefined && request.trim().length >= minimum
		? results?.slice(0, limit) ?? valueMatches(request, choices, limit).map(label => ({ key: label, label })) : []);

	function close() { request = undefined; }
	function pick(index: number) {
		if (!field || field.value !== request || field.disabled || field.readOnly || document.activeElement !== field) return close();
		const row = rows[index];
		if (row && onselect) {
			close();
			onselect(row.key);
			return;
		}
		const value = row?.label;
		if (!value || (field.maxLength >= 0 && value.length > field.maxLength)) return close();
		field.value = value;
		field.setSelectionRange(value.length, value.length);
		field.dispatchEvent(new Event('input', { bubbles: true }));
		close();
	}

	$effect(() => {
		const input = field;
		if (!input) return;
		const start = (event: Event) => {
			if (input.disabled || input.readOnly || document.activeElement !== input ||
				(event instanceof InputEvent && event.isComposing)) return close();
			request = input.value;
			list?.reset();
		};
		// Dismissing a dialog can synchronously blur its focused input during
		// Svelte's teardown. Only a field that is still mounted can close a list.
		const blur = () => queueMicrotask(() => {
			if (input.isConnected && field === input && document.activeElement !== input) close();
		});
		const key = (event: KeyboardEvent) => {
			if (request === undefined && event.key === 'ArrowDown') start(event);
			else list?.handleKey(event);
		};
		input.addEventListener('keydown', key);
		input.addEventListener('input', start);
		input.addEventListener('click', start);
		input.addEventListener('compositionstart', close);
		input.addEventListener('compositionend', start);
		input.addEventListener('blur', blur);
		return () => {
			input.removeEventListener('keydown', key);
			input.removeEventListener('input', start);
			input.removeEventListener('click', start);
			input.removeEventListener('compositionstart', close);
			input.removeEventListener('compositionend', start);
			input.removeEventListener('blur', blur);
			close();
		};
	});
</script>

{#if field && rows.length}
	<SuggestionList bind:this={list} {field} items={rows} {label} onpick={pick} onclose={close} />
{/if}
