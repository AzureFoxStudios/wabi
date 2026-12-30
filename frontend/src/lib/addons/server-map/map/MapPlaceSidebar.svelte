<script lang="ts">
	import { _ } from '$lib/i18n';
	import { createEventDispatcher } from 'svelte';
	import { directoryNavigation } from '$lib/suggestions/directory';
	import { brandName } from '$lib/branding';
	import { placeRegistryLoading } from '$lib/placeRegistry';
	import type { PlaceRecord } from '$lib/placeRegistry';
	import { resolvePlaceAssetUrl } from '$lib/placeRegistry';

	import { thing, type Thing } from '$lib/context-menu/thing';
	import { refActions, refEntry } from '$lib/context-menu/refThing';

	const places = directoryNavigation(true);
	export let variant: 'compact' | 'full' | 'detached';
	export let searchQuery: string;
	export let loading: boolean;
	export let loadError: string;
	export let canManagePlaces: boolean;
	export let visiblePlaces: PlaceRecord[];
	export let activePlace: PlaceRecord | null;
	export let editorMode: 'view' | 'edit' | 'new';
	export let normalizedQuery: string;

	function getPlacePreviewUrl(place: PlaceRecord | null): string | null {
		if (!place) return null;
		const firstLayerImage =
			place.mapLayers.find((layer) => Boolean(resolvePlaceAssetUrl(layer.imageUrl)))?.imageUrl || null;
		return resolvePlaceAssetUrl(firstLayerImage || place.mapImageUrl || null);
	}

	const placeThing = (place: PlaceRecord): Thing => {
		const record = { kind: 'place' as const, id: place.id, slug: place.slug, title: place.name, channelId: '' };
		const manage = canManagePlaces && variant !== 'compact';
		return {
			kind: 'place',
			title: place.name,
			actions: () => ({
				open: () => dispatch('selectPlace', place),
				share: refActions(record).share,
				edit: manage ? () => dispatch('editPlace', place) : undefined,
				own: [refEntry(record)],
				remove: manage ? { asks: 'itself', run: () => dispatch('deletePlace', place) } : undefined
			})
		};
	};

	const dispatch = createEventDispatcher<{
		refresh: void;
		newPlace: void;
		editPlace: PlaceRecord | undefined;
		deletePlace: PlaceRecord;
		selectPlace: PlaceRecord;
		searchChange: string;
	}>();
</script>

<div class="map-sidebar">
	<div class="map-sidebar-header">
		<div>
			<h2>{$_('mps.places')}</h2>
		</div>
		<button class="w-btn w-btn--sm" type="button" aria-label={$_('mps.refresh')} title={$_('mps.refresh')} on:click={() => dispatch('refresh')} disabled={loading || $placeRegistryLoading}>
			{loading || $placeRegistryLoading ? $_('donation_config.refreshing') : '↻'}
		</button>
	</div>

	<label class="search-field">
		<span>{$_('mps.search_label')}</span>
		<input use:places.field type="text" value={searchQuery} on:input={(event) => dispatch('searchChange', (event.currentTarget as HTMLInputElement).value)} placeholder={$_('mps.search_placeholder')} />
	</label>

	{#if canManagePlaces && variant !== 'compact'}
		<div class="admin-actions">
			<button class="w-btn w-btn--sm" type="button" on:click={() => dispatch('newPlace')}>{$_('mps.new_place')}</button>
			{#if activePlace}
				<button class="w-btn w-btn--sm" type="button" on:click={() => dispatch('editPlace')}>{$_('mps.edit_place')}</button>
			{/if}
		</div>
	{/if}

	{#if loadError}
		<p class="state-message error">{loadError}</p>
	{/if}

	<div class="place-list-header">
		<strong>{$_('mps.places')}</strong>
		<span>{visiblePlaces.length}</span>
	</div>

	{#if loading && visiblePlaces.length === 0}
		<p class="state-message">{$_('mps.loading')}</p>
	{:else if visiblePlaces.length === 0}
		<div class="state-message">
			<div>{normalizedQuery ? $_('mps.no_match') : $_('mps.none_configured')}</div>
		</div>
	{:else}
		<div class="place-list" use:places.list role="list">
			{#each visiblePlaces as place (place.id)}
				{@const placePreviewUrl = getPlacePreviewUrl(place)}
				<button type="button" class="place-item" use:thing={placeThing(place)} class:active={activePlace?.id === place.id && editorMode === 'view'} on:click={() => dispatch('selectPlace', place)}>
					<div class="place-thumb" class:has-preview={Boolean(placePreviewUrl)}>
						{#if placePreviewUrl}
							<img src={placePreviewUrl} alt="" loading="lazy" decoding="async" />
						{:else}
							<span>{place.name.charAt(0).toUpperCase()}</span>
						{/if}
					</div>
					<div class="place-copy">
						<div class="place-copy-heading">
							<strong>{place.name}</strong>
							<small>@{place.slug}</small>
						</div>
						<div class="place-chip-row">
							{#if place.building}
								<span class="place-chip">{place.building}</span>
							{/if}
							{#if place.floor}
								<span class="place-chip">{$_('mp.floor', { values: { floor: place.floor } })}</span>
							{/if}
							{#if place.mapLayers.length > 0 || place.mapImageUrl}
								<span class="place-chip">{$_((place.mapLayers.length || 1) === 1 ? 'mp.layer_one' : 'mp.layer_other', { values: { count: place.mapLayers.length || 1 } })}</span>
							{/if}
							{#if place.pois.length > 0}
								<span class="place-chip">{$_(place.pois.length === 1 ? 'mp.poi_one' : 'mp.poi_other', { values: { count: place.pois.length } })}</span>
							{/if}
							{#if place.lat != null && place.lon != null}
								<span class="place-chip">OSM</span>
							{/if}
						</div>
					</div>
				</button>
			{/each}
		</div>
	{/if}
</div>
