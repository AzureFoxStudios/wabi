<script lang="ts">
 import { _ } from '$lib/i18n';
 import MapVectorStage from './MapVectorStage.svelte';
 import { createEventDispatcher } from 'svelte';
 export let isCompactLayout: boolean;
 export let canManagePlaces: boolean;
 export let placesAvailable = false;
 export let placesLoading = false;
 const dispatch = createEventDispatcher<{ newPlace: void; retry: void }>();
</script>
<div class="world-map" class:compact={isCompactLayout}>
	<MapVectorStage />
	<div class="world-map-caption">
		<span role="status">{placesLoading ? $_('map_stage.places_loading') : placesAvailable ? $_('map_stage.places_none') : $_('map_stage.places_unavailable')}</span>
		{#if !placesAvailable && !placesLoading}<button type="button" class="w-btn w-btn--sm" on:click={() => dispatch('retry')}>{$_('common.retry')}</button>{/if}
		{#if canManagePlaces && placesAvailable}<button type="button" class="w-btn w-btn--sm" on:click={() => dispatch('newPlace')}>{$_('map_stage.add_place')}</button>{/if}
	</div>
</div>

<style>
	.world-map {
		position: relative;
		flex: 1;
		height: 100%;
		min-height: 320px;
		container-type: inline-size;
	}
	.world-map-caption {
		position: absolute;
		inset-block-end: 12px;
		inset-inline-start: 12px;
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px 12px;
		max-width: calc(100% - 80px);
		padding: 8px 8px 8px 12px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-md);
		background: var(--w-bg);
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	/* On a narrow map the names of the map makers reach across to this corner. The help for 3D goes above both. */
	@container (max-width: 760px) {
		.world-map-caption { inset-block-end: calc(16px + 32px * var(--w-fs, 1)); }
		.world-map :global(.navigation-help) { inset-block-end: calc(68px + 52px * var(--w-fs, 1)); max-width: calc(100% - 80px); }
	}
</style>
