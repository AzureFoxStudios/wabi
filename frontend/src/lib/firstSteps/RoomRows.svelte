<!-- The rooms of a new server as a list: rename, change the kind, move, throw out, add. -->
<script lang="ts">
	import { tick } from 'svelte';
	import { _ } from '$lib/i18n';
	import { ROOM_KINDS, type RoomKind } from '$lib/communityBlueprint';
	import Icon from '$lib/components/ui/Icon.svelte';
	import type { IconName } from '$lib/components/ui/icons';
	import { dragRows } from '$lib/houseRules/dragRows.svelte';
	import { MOST_ROOMS, newRoom, type Room } from './answers';

	let { rooms, onchange, wrong = null }: { rooms: Room[]; onchange: (rooms: Room[]) => void; /** The room that needs another name. */ wrong?: number | null } = $props();
	const uid = $props.id();
	const ICON: Record<RoomKind, IconName> = { folder: 'folder', text: 'hash', voice: 'voice', announcement: 'megaphone', forum: 'forum', wiki: 'bookOpen', gallery: 'image', planning: 'columns' };
	let list = $state<HTMLElement | null>(null);
	let said = $state('');

	const nameOf = (room: Room) => room.name.trim() || $_('first_steps.unnamed');
	const folderOf = (rows: Room[], at: number) => rows.slice(0, at).findLast((row) => row.kind === 'folder');
	const closed = $derived(rooms.filter((room) => room.closedFor));
	const focus = (id: number, what: string) => tick().then(() => list?.querySelector<HTMLElement>(`[data-id="${id}"] ${what}`)?.focus());

	const drag = dragRows<Room>({
		rows: () => rooms, list: () => list,
		change: (next, id) => {
			const at = next.findIndex((room) => room.id === id), folder = next[at].inside ? folderOf(next, at) : undefined;
			onchange(next);
			said = folder ? $_('first_steps.moved_inside', { values: { name: nameOf(next[at]), folder: nameOf(folder) } }) : $_('first_steps.moved', { values: { name: nameOf(next[at]), at: at + 1, all: next.length } });
			void focus(id, '.grip');
		}
	});
	const change = (id: number, what: Partial<Room>) => onchange(rooms.map((room) => (room.id === id ? { ...room, ...what } : room)));
	function remove(at: number): void {
		const gone = rooms[at], beside = rooms[at + 1] ?? rooms[at - 1];
		let freed = gone.kind === 'folder';
		// What stood in a folder stays, and stands on its own now.
		onchange(rooms.flatMap((room, index) => {
			if (index === at) return [];
			if (index > at && !room.inside) freed = false;
			return [freed && index > at ? { ...room, inside: false } : room];
		}));
		if (beside) void focus(beside.id, '.out');
	}
	function add(kind: RoomKind): void {
		const last = rooms.at(-1), room = newRoom(kind, '', kind !== 'folder' && Boolean(last && (last.inside || last.kind === 'folder')));
		onchange([...rooms, room]);
		void focus(room.id, '.name');
	}
</script>

{#if rooms.length}
	<ul class="rows" bind:this={list}>
		{#each rooms as room, at (room.id)}
			<li class="row" class:inside={room.inside} class:folder={room.kind === 'folder'} class:going={drag.from === at} class:line={drag.line?.at === at} class:line-in={drag.line?.at === at && drag.line.inside} class:end={at === rooms.length - 1 && drag.line?.at === rooms.length} class:end-in={drag.line?.inside} data-row data-id={room.id}>
				<button type="button" class="grip" aria-label={$_('first_steps.room_move', { values: { name: nameOf(room) } })} aria-roledescription="↑ ↓" onpointerdown={(event) => drag.grab(event, at)} onkeydown={(event) => drag.key(event, at)}><Icon name="grip" size={16} /></button>
				{#if room.kind === 'folder'}<span class="kind"><Icon name={room.closedFor ? 'lock' : 'folder'} size={17} /></span>
				{:else}<span class="kind can"><Icon name={ICON[room.kind]} size={17} /><select value={room.kind} title={$_(`first_steps.kind_${room.kind}`)} aria-label={$_('first_steps.room_kind', { values: { name: nameOf(room) } })} onchange={(event) => change(room.id, { kind: event.currentTarget.value as RoomKind })}>{#each ROOM_KINDS.filter((kind) => kind !== 'folder') as kind (kind)}<option value={kind}>{$_(`first_steps.kind_${kind}`)}</option>{/each}</select></span>{/if}
				<input class="name" value={room.name} maxlength="40" autocomplete="off" enterkeyhint="next" placeholder={$_(`first_steps.kind_${room.kind}`)} aria-label={$_(room.kind === 'folder' ? 'first_steps.folder_name' : 'first_steps.room_name', { values: { number: at + 1 } })} aria-invalid={wrong === room.id || undefined} aria-describedby={wrong === room.id ? 'fs-wrong' : undefined} oninput={(event) => change(room.id, { name: event.currentTarget.value })} />
				<button type="button" class="out" aria-label={$_('first_steps.room_remove', { values: { name: nameOf(room) } })} onclick={() => remove(at)}><Icon name="x" size={16} /></button>
			</li>
		{/each}
	</ul>
{:else}<p class="none">{$_('first_steps.rooms_none')}</p>{/if}
{#each closed as folder (folder.id)}<p class="closed" id="{uid}-{folder.id}"><Icon name="lock" size={14} />{$_('first_steps.rooms_closed', { values: { role: folder.closedFor, folder: nameOf(folder) } })}</p>{/each}
<div class="add">
	<button type="button" class="w-btn w-btn--sm" disabled={rooms.length >= MOST_ROOMS} onclick={() => add('text')}><Icon name="plus" size={14} />{$_('first_steps.room_add')}</button>
	<button type="button" class="w-btn w-btn--sm" disabled={rooms.length >= MOST_ROOMS} onclick={() => add('folder')}><Icon name="plus" size={14} />{$_('first_steps.folder_add')}</button>
</div>
<p class="sr-only" aria-live="polite">{said}</p>

<style>
	.inside { margin-left: 24px; }
	.folder .name { font-weight: 500; }
	.none { margin: 0; color: var(--w-mute); }
	.closed { display: flex; gap: 8px; margin: 10px 0 0; color: var(--w-mute); font: var(--w-t-small); }
	.closed :global(svg) { margin-top: 2px; }
</style>
