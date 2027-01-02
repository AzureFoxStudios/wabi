<!-- What somebody kept on the map: their lists, and every spot by its name. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { thing, type Thing } from '$lib/context-menu/thing';
	import ThingDots from '$lib/context-menu/ThingDots.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import type { MapWaypoint } from './mapWaypoints';
	import { farWords, lengthOf, spotsOf, type SpotList } from './spotLists';

	let { pins, lists, language, pinThing, listThing, onpin, onlist, onnewlist }: {
		pins: MapWaypoint[];
		lists: SpotList[];
		language: string;
		pinThing: (pin: MapWaypoint) => Thing;
		listThing: (list: SpotList) => Thing;
		onpin: (pin: MapWaypoint) => void;
		onlist: (list: SpotList) => void;
		onnewlist: () => void;
	} = $props();

	const sorted = $derived(pins.toSorted((a, b) => a.name.localeCompare(b.name, language)));
	const sizeOf = (list: SpotList): string => {
		const spots = spotsOf(list, pins);
		return [$_('street_map.spots', { values: { count: spots.length } }), spots.length > 1 ? farWords(lengthOf(spots), language) : ''].filter(Boolean).join(' · ');
	};
</script>

<div class="head"><span class="w-kicker">{$_('street_map.lists')}</span><button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={onnewlist}><Icon name="plus" size={14} />{$_('street_map.new_list')}</button></div>
{#if lists.length}
	<ul>
		{#each lists as list (list.id)}
			{@const menu = listThing(list)}
			<li use:thing={menu}><button type="button" class="row" data-thing-link onclick={() => onlist(list)}><Icon name="listOrdered" size={16} /><span class="name">{list.name}</span><span class="hint" data-thing-tail>{sizeOf(list)}</span></button><ThingDots thing={menu} over /></li>
		{/each}
	</ul>
{/if}
<div class="head"><span class="w-kicker">{$_('street_map.spots_kicker')}</span></div>
{#if sorted.length}
	<ul>
		{#each sorted as pin (pin.id)}
			{@const menu = pinThing(pin)}
			<li use:thing={menu}><button type="button" class="row" data-thing-link onclick={() => onpin(pin)}><Icon name="pin" size={16} /><span class="name">{pin.name}</span></button><ThingDots thing={menu} over /></li>
		{/each}
	</ul>
{:else}<p>{$_('street_map.nothing_saved')}</p>{/if}
<p>{$_('street_map.only_here')}</p>

<style>
	.head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		min-height: 32px;
		padding-inline: 8px 0;
	}
	ul {
		margin: 0 0 8px;
		padding: 0;
		list-style: none;
	}
	.row {
		display: grid;
		grid-template-columns: 16px minmax(0, 1fr) auto;
		align-items: center;
		gap: 10px;
		width: 100%;
		min-height: 36px;
		padding: 0 8px;
		border: 0;
		border-radius: var(--radius-md);
		background: none;
		color: var(--w-text);
		font: var(--w-t-ui);
		text-align: start;
		cursor: pointer;
	}
	.row:hover {
		background: var(--w-raise);
	}
	.name {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.hint,
	p {
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	p {
		margin: 4px 8px 8px;
	}
	@media (pointer: coarse) {
		.row {
			min-height: 44px;
		}
	}
</style>
