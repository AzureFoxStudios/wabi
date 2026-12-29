<script lang="ts">
	/**
	 * The rooms of this server with what an AI may do in each: nothing, read, post when called, post
	 * on its own. It sends nothing: the screen around it keeps the choices and decides what to do
	 * with them. Build `rooms` with botRoomList(channels, access); null as access for a new AI.
	 */
	import { _ } from '$lib/i18n';
	import type { Rights } from '$lib/botRoomAccess';
	import { botRoomGroups, chooseAll, chooseRoom, chosen, rightsFor, sameInAll, type BotRoom, type BotRoomChoices } from '$lib/botRoomList';
	import Select, { type SelectOption } from './ui/Select.svelte';

	let { rooms, choices, onchoose, label, ofAMember = false, isNew = false, disabled = false }: {
		rooms: BotRoom[];
		/** Only the rooms that differ from what is saved. */
		choices: BotRoomChoices;
		onchoose: (choices: BotRoomChoices) => void;
		label: string;
		/** A member's own AI never posts announcements. */
		ofAMember?: boolean;
		/** Nothing is saved yet, so no room is marked as changed. */
		isNew?: boolean;
		disabled?: boolean;
	} = $props();

	const SEARCH_FROM = 9;
	const uid = $props.id();
	let search = $state('');
	const groups = $derived(botRoomGroups(rooms, search));

	const option = (rights: Rights, type = ''): SelectOption => ({
		value: rights, label: $_(`bot_rooms.${rights}`),
		hint: rights === 'answer' ? $_(type === 'announcement' ? 'bot_rooms.answer_news' : 'bot_rooms.answer_hint') : rights === 'unasked' ? $_('bot_rooms.unasked_hint') : undefined
	});
</script>

{#if rooms.length === 0}
	<p>{$_('bot_rooms.no_rooms')}</p>
{:else}
	<div class="rooms" role="group" aria-label={label}>
		{#if rooms.length > 1}
			<div class="top">
				{#if rooms.length >= SEARCH_FROM}
					<input class="w-field" type="search" bind:value={search} placeholder={$_('bot_rooms.search')} aria-label={$_('bot_rooms.search')} onkeydown={(event) => { if (event.key === 'Enter') event.preventDefault(); }} />
				{/if}
				<Select controlled align="end" label={$_('bot_rooms.all')} placeholder={$_('bot_rooms.mixed')} options={(['none', 'read', 'answer'] as const).map((rights) => option(rights))} value={sameInAll(rooms, choices) ?? ''} {disabled} onchange={(rights) => onchoose(chooseAll(rooms, rights as Rights))} />
			</div>
		{/if}
		{#each groups as group (group.labelKey)}
			<div class="kind" role="group" aria-labelledby="{uid}-{group.labelKey}">
				<h4 id="{uid}-{group.labelKey}">{$_(group.labelKey)}</h4>
				<div class="grid">
					{#each group.rooms as room (room.id)}
						{@const rights = chosen(room, choices)}
						<div class="room" class:off={rights === 'none'} class:changed={!isNew && rights !== room.rights}>
							<b>#{room.name}</b>
							<Select controlled align="end" ariaLabel="#{room.name}" options={rightsFor(room.type, ofAMember).map((entry) => option(entry, room.type))} value={rights} {disabled} onchange={(next) => onchoose(chooseRoom(choices, room, next as Rights))} />
						</div>
					{/each}
				</div>
			</div>
		{:else}
			<p role="status">{$_('bot_rooms.no_match')}</p>
		{/each}
	</div>
{/if}

<style>
	.rooms { display: grid; gap: 14px; min-width: 0; }
	.top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
	.w-field { flex: 1 1 12rem; max-width: 20rem; }
	.top > :global(.w-select) { margin-inline-start: auto; }
	p { margin: 0; color: var(--w-mute); font: var(--w-t-small); }
	h4 { margin: 0 0 2px; font: var(--w-t-label); color: var(--w-mute); }
	.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 19rem), 1fr)); gap: 0 28px; }
	/* With room for it, the kind stands beside its channels, so the list stays short. */
	@media (min-width: 1000px) {
		.rooms { gap: 4px; }
		.top { margin-bottom: 8px; }
		.kind { display: grid; grid-template-columns: 9rem minmax(0, 1fr); gap: 0 16px; }
		.kind h4 { margin: 0; padding: 11px 0; }
	}
	.room { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-width: 0; padding: 5px 0; }
	b { min-width: 0; overflow-wrap: anywhere; font: var(--w-t-label); color: var(--w-text); }
	.off b { color: var(--w-mute); font-weight: 400; }
	.room > :global(.w-select) { flex: none; justify-content: space-between; min-width: 7.5rem; max-width: 62%; }
	/* Not saved yet. */
	.changed > :global(.w-select) { border-color: var(--w-sig); }
	@media (max-width: 640px) { .rooms :global(.w-select) { min-height: 44px; } }
</style>
