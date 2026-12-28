<!--
	Who can open a room: type a role, click it, and it stands above with a green check. Pointing at
	it turns the check into a red x, and a click takes it off again. Nothing picked is everybody.
	The rules of what goes together are in channelSettingsModel; this only shows and reports.
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { listedRoles, refreshRoleHolders } from '$lib/serverRoles';
	import Icon from '../ui/Icon.svelte';
	import { accessChoices, dropAccess, pickAccess, pickedAccess, type RoomAccess } from './channelSettingsModel';

	interface Props {
		access: RoomAccess;
		label: string;
		/** Off for a server that cannot keep roles with a room: then only the ranks are offered. */
		withRoles?: boolean;
		onchange: (access: RoomAccess) => void;
	}
	let { access, label, withRoles = true, onchange }: Props = $props();

	const uid = $props.id();
	let query = $state('');
	let open = $state(false);
	/** -1: nothing marked, so Enter picks nothing by accident. */
	let active = $state(-1);
	let input = $state<HTMLInputElement | null>(null);
	let list = $state<HTMLUListElement | null>(null);

	const roles = $derived(withRoles ? $listedRoles : []);
	const picked = $derived(pickedAccess(access, $listedRoles, $_));
	const choices = $derived(accessChoices(access, roles, query, $_));
	const pickable = $derived(choices.filter((choice) => !choice.already));

	onMount(() => void refreshRoleHolders());
	$effect(() => { if (open) list?.scrollIntoView({ block: 'nearest' }); });
	$effect(() => { if (open && active >= 0) list?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }); });

	function pick(id: string) {
		query = '';
		active = -1;
		// Or it would lie over the next field; typing or a click opens it again.
		open = false;
		onchange(pickAccess(access, id));
	}
	function drop(id: string) {
		onchange(dropAccess(access, id));
		input?.focus();
		open = false;
	}
	function onkeydown(event: KeyboardEvent) {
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
	class="role-pick"
	role="group"
	aria-label={label}
	onfocusout={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) { open = false; active = -1; } }}
>
	<div class="role-pick__picked" aria-live="polite">
		{#each picked as choice (choice.id)}
			<button type="button" class="role-chip" aria-label={$_('role_pick.remove', { values: { name: choice.label } })} onclick={() => drop(choice.id)}>
				<span class="role-chip__mark" aria-hidden="true"><Icon name="check" size={14} /><Icon name="x" size={14} /></span>
				<span class="role-chip__name">{choice.label}</span>
			</button>
		{:else}
			<span class="role-pick__all">{$_('chset_model.gate_all')}</span>
		{/each}
	</div>
	<div class="role-pick__find">
		<label class="w-field role-pick__field">
			<Icon name="search" size={16} />
			<input
				bind:this={input}
				bind:value={query}
				type="text"
				role="combobox"
				aria-label="{label}: {$_('role_pick.find')}"
				aria-expanded={open}
				aria-controls="{uid}-list"
				aria-autocomplete="list"
				aria-activedescendant={open && active >= 0 ? `${uid}-${active}` : undefined}
				placeholder={$_('role_pick.find')}
				autocomplete="off"
				spellcheck="false"
				oninput={() => { open = true; active = query.trim() ? 0 : -1; }}
				onfocus={() => (open = true)}
				onclick={() => (open = true)}
				{onkeydown}
			/>
		</label>
		{#if open}
			<ul class="role-pick__list w-pop" id="{uid}-list" role="listbox" aria-label={label} bind:this={list}>
				{#each choices as choice (choice.id)}
					{@const at = pickable.indexOf(choice)}
					<!-- svelte-ignore a11y_click_events_have_key_events (the search field above has the keys) -->
					<li
						id={at < 0 ? undefined : `${uid}-${at}`}
						role="option"
						class="role-pick__option"
						aria-selected={at >= 0 && at === active}
						aria-disabled={choice.already}
						onmousedown={(event) => event.preventDefault()}
						onmouseenter={() => (active = at)}
						onclick={() => { if (!choice.already) pick(choice.id); }}
					>
						<span>{choice.label}</span>{#if choice.already}<small>{$_('role_pick.already')}</small>{/if}
					</li>
				{:else}
					<li class="role-pick__none" role="presentation">{$_('role_pick.none', { values: { query: query.trim() } })}</li>
				{/each}
				{#if withRoles && !roles.length && !query.trim()}<li class="role-pick__none" role="presentation">{$_('role_pick.no_roles')}</li>{/if}
			</ul>
		{/if}
	</div>
	{#if access.roleIds.length}<p class="w-field-hint role-pick__note">{$_('role_pick.staff_too')}</p>{/if}
</div>

<style>
	.role-pick {
		display: grid;
		gap: 8px;
		min-width: 0;
	}
	.role-pick__picked {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 6px;
		min-height: 30px;
	}
	.role-pick__all {
		color: var(--w-mute);
		font: var(--w-t-ui);
	}
	.role-chip {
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
	.role-chip__name {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.role-chip__mark {
		display: grid;
		flex: none;
		color: var(--w-ok);
	}
	.role-chip__mark > :global(*) {
		grid-area: 1 / 1;
		transition: opacity 120ms ease, transform 120ms ease;
	}
	.role-chip__mark > :global(:last-child) {
		opacity: 0;
		color: var(--w-danger);
		transform: rotate(-90deg);
	}
	.role-chip:is(:hover, :focus-visible) {
		border-color: var(--w-danger);
		background: color-mix(in srgb, var(--w-danger) 12%, var(--w-bg));
	}
	.role-chip:is(:hover, :focus-visible) .role-chip__mark > :global(:first-child) {
		opacity: 0;
		transform: rotate(90deg);
	}
	.role-chip:is(:hover, :focus-visible) .role-chip__mark > :global(:last-child) {
		opacity: 1;
		transform: none;
	}
	/* Nothing to point with: the check stays and the x stands beside it. */
	@media (hover: none) {
		.role-chip {
			min-height: 40px;
		}
		.role-chip__mark {
			grid-auto-flow: column;
			gap: 4px;
		}
		.role-chip__mark > :global(*) {
			grid-area: auto;
		}
		.role-chip .role-chip__mark > :global(*) {
			opacity: 1 !important;
			transform: none !important;
		}
	}
	.role-pick__find {
		position: relative;
	}
	.role-pick__field {
		width: 100%;
	}
	.role-pick__list {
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
	.role-pick__option {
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
	.role-pick__option[aria-selected='true'] {
		background: var(--w-raise);
	}
	.role-pick__option[aria-disabled='true'] {
		color: var(--w-mute);
		cursor: default;
	}
	.role-pick__option small,
	.role-pick__none {
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.role-pick__none {
		padding: 8px 10px;
	}
	.role-pick__note {
		margin: 0;
	}
	@media (pointer: coarse) {
		.role-pick__option {
			min-height: 44px;
		}
	}
</style>
