<script lang="ts">
	/**
	 * The rooms of this server with a tick for each one a bot may use, grouped by kind. It sends
	 * nothing: the screen around it keeps the choices and decides what to do with them. Build
	 * `rooms` with botRoomList(channels, access); pass null as access for a bot that has none yet.
	 */
	import { _ } from '$lib/i18n';
	import { botRoomGroups, chooseRoom, type BotRoom, type BotRoomChoices } from '$lib/botRoomList';
	import Switch from './ui/Switch.svelte';

	let { rooms, choices, onchoose, label, describedby, disabled = false, changedNote = '', onunprompted }: {
		rooms: BotRoom[];
		/** Only the rooms that differ from what is saved. */
		choices: BotRoomChoices;
		onchoose: (choices: BotRoomChoices) => void;
		label: string;
		describedby?: string;
		disabled?: boolean;
		/** Said beside a room whose tick is not saved yet; leave out where nothing is saved yet. */
		changedNote?: string;
		/** Offers a switch, for each room the bot has, to let it post there without being called. It shows what is saved. */
		onunprompted?: (room: BotRoom, allow: boolean) => void;
	} = $props();

	const SEARCH_FROM = 9;
	const uid = $props.id();
	let search = $state('');
	const groups = $derived(botRoomGroups(rooms, search));
</script>

{#if rooms.length === 0}
	<p>{$_('bot_rooms.no_rooms')}</p>
{:else}
	<div class="rooms" role="group" aria-label={label} aria-describedby={describedby}>
		{#if rooms.length >= SEARCH_FROM}
			<input class="w-field" type="search" bind:value={search} placeholder={$_('bot_rooms.search')} aria-label={$_('bot_rooms.search')} onkeydown={(event) => { if (event.key === 'Enter') event.preventDefault(); }} />
		{/if}
		{#if onunprompted && rooms.some((room) => room.granted)}<p id="{uid}-posting">{$_('bot_rooms.unprompted_means')}</p>{/if}
		{#each groups as group (group.labelKey)}
			<div role="group" aria-labelledby="{uid}-g-{group.labelKey}">
				<h4 id="{uid}-g-{group.labelKey}">{$_(group.labelKey)}</h4>
				<div class="grid">
					{#each group.rooms as room (room.id)}
						{@const ticked = choices[room.id] ?? room.granted}
						{@const changed = Boolean(changedNote) && ticked !== room.granted}
						<div class="room" class:changed>
							<label>
								<input type="checkbox" class="w-check" checked={ticked} {disabled} aria-labelledby="{uid}-n-{room.id}" aria-describedby="{uid}-d-{room.id}" onchange={(event) => onchoose(chooseRoom(choices, room, event.currentTarget.checked))} />
								<span>
									<b id="{uid}-n-{room.id}">#{room.name}</b>
									<span id="{uid}-d-{room.id}">
										{#if changed}<small class="note">{changedNote}</small>{/if}
										{#if room.unprompted && !onunprompted}<small>{$_('bot_rooms.unprompted')}</small>{/if}
									</span>
								</span>
							</label>
							{#if onunprompted && room.granted}
								<div class="posting">
									<small id="{uid}-p-{room.id}">{$_('bot_rooms.unprompted')}</small>
									<Switch controlled checked={room.unprompted} disabled={!ticked} labelledby="{uid}-n-{room.id} {uid}-p-{room.id}" describedby="{uid}-posting" onchange={(allow) => onunprompted(room, allow)} />
								</div>
							{/if}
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
	.rooms { display: grid; gap: 12px; min-width: 0; font: 400 calc(13.5px * var(--w-fs, 1))/1.5 var(--w-sans); color: var(--w-text); }
	.w-field { max-width: 30rem; }
	p { margin: 0; color: var(--w-mute); }
	h4 { margin: 0 0 2px; font: 600 calc(12px * var(--w-fs, 1)) var(--w-mono); letter-spacing: 0.08em; text-transform: uppercase; color: var(--w-mute); }
	.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 240px), 1fr)); gap: 0 14px; }
	.room { min-width: 0; border-radius: calc(8px * var(--w-rs, 1)); }
	.room.changed { background: var(--w-raise); }
	label { display: flex; align-items: flex-start; gap: 10px; min-width: 0; padding: 9px 8px; border-radius: inherit; cursor: pointer; }
	label:hover { background: var(--w-raise); }
	label:has(:focus-visible) { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	.w-check { margin-top: 2px; }
	label span { display: grid; min-width: 0; overflow-wrap: anywhere; }
	b { font-weight: 600; }
	small { font: 400 calc(12.5px * var(--w-fs, 1))/1.5 var(--w-sans); color: var(--w-mute); }
	.note { font-weight: 600; color: var(--w-text); }
	/* Under the room's name, past its tick. */
	.posting { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 0 8px 9px 34px; }
	.posting small { min-width: 0; overflow-wrap: anywhere; }
	@media (max-width: 640px) { label { min-height: 44px; box-sizing: border-box; } }
</style>
