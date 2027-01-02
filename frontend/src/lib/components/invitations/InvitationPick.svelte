<!-- How many people, or how long: what most pick stands in the list, and its last line takes any other number. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { MOST_DAYS, MOST_PEOPLE } from '$lib/invitations';
	import Select, { type SelectOption } from '../ui/Select.svelte';

	let { id, label, kind, options, value = $bindable(), disabled = false }: {
		id: string;
		label: string;
		kind: 'people' | 'days';
		options: SelectOption[];
		/** People, or hours. */
		value: string;
		disabled?: boolean;
	} = $props();

	const OTHER = 'other';
	const number = $derived(kind === 'people' ? { start: 10, most: MOST_PEOPLE, each: 1 } : { start: 3, most: MOST_DAYS, each: 24 });
	let own = $state(false);
	let typed = $state<number | null>(null);
	let field = $state<HTMLInputElement>();

	function pick(picked: string) {
		own = picked === OTHER;
		if (!own) { value = picked; return; }
		typed = number.start;
		take();
		// The menu gives the focus back to its button first.
		setTimeout(() => { field?.focus(); field?.select(); });
	}
	/** What can't be is stopped by the field itself when the form is sent. */
	function take() { if (typed) value = String(typed * number.each); }
</script>

<div class="pick">
	<label class="w-label" for={id}>{label}</label>
	<div class="row">
		<Select {id} options={[...options, { value: OTHER, label: $_('invitations.other_number') }]} value={own ? OTHER : value} onchange={pick} ariaLabel={label} {disabled} />
		{#if own}
			<input class="w-field" type="number" inputmode="numeric" required min="1" max={number.most} step="1" bind:this={field} bind:value={typed} oninput={take} aria-label={$_(`invitations.own_${kind}`)} {disabled} />
			<span>{$_(`invitations.unit_${kind}`)}</span>
		{/if}
	</div>
</div>

<style>
	.pick { display: grid; justify-items: start; }
	.row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
	input { width: 88px; }
	span { color: var(--w-mute); font: var(--w-t-small); }
</style>
