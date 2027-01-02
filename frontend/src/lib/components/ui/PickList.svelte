<!--
	Pick some from a list: type, click, and it stands above with a green check. Pointing at it turns
	the check into a red x, and a click takes it off again. This only shows and reports; what can be
	picked, and what picking means, is the caller's (RoleAccessPicker, announcement AIs).
-->
<script lang="ts" module>
	export interface PickChoice {
		id: string;
		label: string;
		/** Nothing to pick: it counts as it is. */
		already?: boolean;
	}
</script>

<script lang="ts">
	import { _ } from '$lib/i18n';
	import Icon from './Icon.svelte';

	interface Props {
		label: string;
		picked: PickChoice[];
		/** What can still be picked and matches the typed words. */
		find: (query: string) => PickChoice[];
		placeholder: string;
		/** Said when nothing is picked. */
		emptyText: string;
		noneText: (query: string) => string;
		alreadyText?: string;
		/** Said under the choices while nothing is typed. */
		listNote?: string;
		onpick: (id: string) => void;
		ondrop: (id: string) => void;
	}
	let { label, picked, find, placeholder, emptyText, noneText, alreadyText = '', listNote = '', onpick, ondrop }: Props = $props();

	const uid = $props.id();
	let query = $state('');
	let open = $state(false);
	/** -1: nothing marked, so Enter picks nothing by accident. */
	let active = $state(-1);
	let input = $state<HTMLInputElement | null>(null);
	let list = $state<HTMLUListElement | null>(null);

	const choices = $derived(find(query));
	const pickable = $derived(choices.filter((choice) => !choice.already));

	$effect(() => { if (open) list?.scrollIntoView({ block: 'nearest' }); });
	$effect(() => { if (open && active >= 0) list?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }); });

	function pick(id: string) {
		query = '';
		active = -1;
		// Or it would lie over the next field; typing or a click opens it again.
		open = false;
		onpick(id);
	}
	function drop(id: string) {
		ondrop(id);
		input?.focus();
		open = false;
	}
	function onkeydown(event: KeyboardEvent) {
		// These keys are still choosing characters.
		if (event.isComposing || event.keyCode === 229) return;
		if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			event.preventDefault();
			open = true;
			const step = event.key === 'ArrowDown' ? 1 : -1;
			if (pickable.length) active = active < 0 ? (step > 0 ? 0 : pickable.length - 1) : (active + step + pickable.length) % pickable.length;
		} else if (event.key === 'Enter') {
			// Typed words are looked for, never sent off with the form.
			if (!open && !query.trim()) return;
			event.preventDefault();
			if (pickable[active]) pick(pickable[active].id);
		} else if (event.key === 'Escape' && (open || query)) {
			event.preventDefault();
			event.stopPropagation();
			query = '';
			open = false;
		}
	}
</script>

<div
	class="pick"
	role="group"
	aria-label={label}
	onfocusout={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) { open = false; active = -1; } }}
>
	<div class="pick__picked" aria-live="polite">
		{#each picked as choice (choice.id)}
			<button type="button" class="pick-chip" aria-label={$_('common.remove_named', { values: { name: choice.label } })} onclick={() => drop(choice.id)}>
				<span class="pick-chip__mark" aria-hidden="true"><i class="pick-chip__on"><Icon name="check" size={14} /></i><i class="pick-chip__off"><Icon name="x" size={14} /></i></span>
				<span class="pick-chip__name">{choice.label}</span>
			</button>
		{:else}
			<span class="pick__all">{emptyText}</span>
		{/each}
	</div>
	<div class="pick__find">
		<label class="w-field pick__field">
			<Icon name="search" size={16} />
			<input
				bind:this={input}
				bind:value={query}
				type="text"
				role="combobox"
				aria-label="{label}: {placeholder}"
				aria-expanded={open}
				aria-controls="{uid}-list"
				aria-autocomplete="list"
				aria-activedescendant={open && active >= 0 ? `${uid}-${active}` : undefined}
				{placeholder}
				autocomplete="off"
				spellcheck="false"
				oninput={() => { open = true; active = query.trim() ? 0 : -1; }}
				onfocus={() => (open = true)}
				onclick={() => (open = true)}
				{onkeydown}
			/>
		</label>
		{#if open}
			<ul class="pick__list w-pop" id="{uid}-list" role="listbox" aria-label={label} bind:this={list}>
				{#each choices as choice (choice.id)}
					{@const at = pickable.indexOf(choice)}
					<!-- svelte-ignore a11y_click_events_have_key_events (the search field above has the keys) -->
					<li
						id={at < 0 ? undefined : `${uid}-${at}`}
						role="option"
						class="pick__option"
						aria-selected={at >= 0 && at === active}
						aria-disabled={choice.already}
						onmousedown={(event) => event.preventDefault()}
						onmouseenter={() => (active = at)}
						onclick={() => { if (!choice.already) pick(choice.id); }}
					>
						<span>{choice.label}</span>{#if choice.already}<small>{alreadyText}</small>{/if}
					</li>
				{:else}
					<li class="pick__none" role="presentation">{noneText(query.trim())}</li>
				{/each}
				{#if listNote && !query.trim()}<li class="pick__none" role="presentation">{listNote}</li>{/if}
			</ul>
		{/if}
	</div>
</div>

<style>
	.pick {
		display: grid;
		gap: 8px;
		min-width: 0;
	}
	.pick__picked {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 6px;
		min-height: 30px;
	}
	.pick__all {
		color: var(--w-mute);
		font: var(--w-t-ui);
	}
	.pick-chip {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		max-width: 100%;
		min-height: 30px;
		padding: 0 12px 0 8px;
		border: var(--w-bw) solid color-mix(in srgb, var(--w-ok) 55%, transparent);
		border-radius: calc(15px * var(--w-rs, 1));
		background: color-mix(in srgb, var(--w-ok) 12%, var(--w-bg));
		color: var(--w-text);
		font: var(--w-t-label);
		cursor: pointer;
	}
	.pick-chip__name {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.pick-chip__mark {
		display: grid;
		flex: none;
		color: var(--w-ok);
	}
	/* By name: a rule for "the first thing under the pointer" makes Chromium style whatever the pointer is over, a whole message too. */
	.pick-chip__mark > i {
		display: grid;
		grid-area: 1 / 1;
		transition: opacity 120ms ease, transform 120ms ease;
	}
	.pick-chip__off {
		opacity: 0;
		color: var(--w-danger);
		transform: rotate(-90deg);
	}
	.pick-chip:is(:hover, :focus-visible) {
		border-color: var(--w-danger);
		background: color-mix(in srgb, var(--w-danger) 12%, var(--w-bg));
	}
	.pick-chip:is(:hover, :focus-visible) .pick-chip__on {
		opacity: 0;
		transform: rotate(90deg);
	}
	.pick-chip:is(:hover, :focus-visible) .pick-chip__off {
		opacity: 1;
		transform: none;
	}
	/* Nothing to point with: the check stays and the x stands beside it. */
	@media (hover: none) {
		.pick-chip {
			min-height: 40px;
		}
		.pick-chip__mark {
			grid-auto-flow: column;
			gap: 4px;
		}
		.pick-chip__mark > i {
			grid-area: auto;
		}
		.pick-chip .pick-chip__mark > i {
			opacity: 1 !important;
			transform: none !important;
		}
	}
	.pick__find {
		position: relative;
	}
	.pick__field {
		width: 100%;
	}
	.pick__list {
		position: absolute;
		z-index: 5;
		inset: calc(100% + 4px) 0 auto;
		max-width: none;
		max-height: 212px;
		margin: 0;
		padding: 4px;
		overflow-y: auto;
		list-style: none;
	}
	.pick__option {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		min-height: 34px;
		padding: 4px 10px;
		border-radius: calc(8px * var(--w-rs, 1));
		color: var(--w-text);
		font: var(--w-t-ui);
		cursor: pointer;
	}
	.pick__option[aria-selected='true'] {
		background: var(--w-raise);
	}
	.pick__option[aria-disabled='true'] {
		color: var(--w-mute);
		cursor: default;
	}
	.pick__option small,
	.pick__none {
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.pick__none {
		padding: 8px 10px;
	}
	@media (pointer: coarse) {
		.pick__option {
			min-height: 44px;
		}
	}
</style>
