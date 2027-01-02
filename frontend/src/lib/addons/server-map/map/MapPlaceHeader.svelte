<script lang="ts">
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
	import { _ } from '$lib/i18n';
	import { createEventDispatcher } from 'svelte';
	import { formatMapPlaceMeta } from '../mapWorkspaceHelpers';
	import type { PlaceRecord } from '$lib/placeRegistry';
	import type { Thing } from '$lib/context-menu/openThing';
	import ThingDots from '$lib/context-menu/ThingDots.svelte';

	export let stagePlace: PlaceRecord | null;
	export let menu: Thing | null = null;
	export let stageMapLayers: PlaceRecord['mapLayers'];
	export let allStagePois: PlaceRecord['pois'];
	export let surfaceHasCustom: boolean;
	export let surfaceHasOsm: boolean;
	export let surfaceMode: 'custom' | 'osm';
	export let canManagePlaces: boolean;
	export let uploadBusy: boolean;
	export let externalUrl: string | null;
	export let modelUrl: string | null;
	export let modelViewerAvailable: boolean;
	export let selectedLayerId: string;
	export let poiDisplayPreference: 'server' | 'label' | 'pin' | 'both';
	export let activeMapLayer: PlaceRecord['mapLayers'][number] | null;
	export let stagePois: PlaceRecord['pois'];
	export let isCompactLayout: boolean;
	export let variant: 'compact' | 'full' | 'detached';

	import {
		formatPoiDisplayPreference,
		formatPoiThemePreset
	} from '../mapWorkspaceHelpers';
	import { setMapPoiDisplayPreference, type MapPoiDisplayPreference } from '$lib/mapDisplayPreferences';

	const dispatch = createEventDispatcher<{
		startQuickMapUpload: void;
		startQuickOsmSetup: void;
		openPlaceModelViewport: void;
		changeSurfaceMode: 'custom' | 'osm';
		changeLayerId: string;
		changePoiDisplayPreference: MapPoiDisplayPreference;
	}>();
</script>

{#if !isCompactLayout}
	<div class="place-header">
		<div class="place-heading">
			<div class="place-kicker">{$_('mp.kicker')}</div>
			<h3>{stagePlace?.name}</h3>
			<p>{stagePlace?.description || formatMapPlaceMeta(stagePlace)}</p>
			<div class="place-chip-row place-chip-row--hero">
				{#if stagePlace?.building}
					<span class="place-chip">{stagePlace.building}</span>
				{/if}
				{#if stagePlace?.floor}
					<span class="place-chip">{$_('mp.floor', { values: { floor: stagePlace.floor } })}</span>
				{/if}
				<span class="place-chip">{$_(stageMapLayers.length === 1 || (stageMapLayers.length === 0 && stagePlace?.mapImageUrl) ? 'mp.layer_one' : 'mp.layer_other', { values: { count: stageMapLayers.length || (stagePlace?.mapImageUrl ? 1 : 0) } })}</span>
				<span class="place-chip">{$_(allStagePois.length === 1 ? 'mp.poi_one' : 'mp.poi_other', { values: { count: allStagePois.length } })}</span>
				{#if surfaceHasCustom}
					<span class="place-chip">{$_('mp.custom_map')}</span>
				{/if}
				{#if surfaceHasOsm}
					<span class="place-chip">{$_('mp.osm_ready')}</span>
				{/if}
			</div>
		</div>
		<div class="place-actions">
			{#if canManagePlaces && !surfaceHasCustom}
				<button class="w-btn w-btn--sm" type="button" on:click={() => dispatch('startQuickMapUpload')} disabled={uploadBusy}>
					{uploadBusy ? $_('message_content.uploading_ellipsis') : $_('mp.upload_custom')}
				</button>
			{/if}
			{#if canManagePlaces && !surfaceHasOsm}
				<button class="w-btn w-btn--sm" type="button" on:click={() => dispatch('startQuickOsmSetup')}>
					{$_('mp.add_osm')}
				</button>
			{/if}
			{#if surfaceHasCustom && surfaceHasOsm}
				<div class="w-seg" role="group" aria-label={$_('mp.surface_label')}>
					<button type="button" aria-pressed={surfaceMode === 'custom'} on:click={() => dispatch('changeSurfaceMode', 'custom')}>{$_('emoji_picker.filters.custom')}</button>
					<button type="button" aria-pressed={surfaceMode === 'osm'} on:click={() => dispatch('changeSurfaceMode', 'osm')}>OSM</button>
				</div>
			{/if}
			{#if externalUrl}
				<a class="w-btn w-btn--sm" href={externalUrl} target="_blank" rel="noreferrer noopener">{$_('mp.open_external')}</a>
			{/if}
			{#if modelUrl}
				{#if modelViewerAvailable}
					<button class="w-btn w-btn--sm" type="button" on:click={() => dispatch('openPlaceModelViewport')}>{$_('mp.open_3d')}</button>
				{/if}
				<a class="w-btn w-btn--sm" href={shownUrl(modelUrl)} target="_blank" rel="noreferrer noopener">{$_('mp.open_model')}</a>
			{/if}
			{#if menu}<ThingDots thing={menu} />{/if}
		</div>
	</div>

	{#if stagePlace?.description}
		<p class="place-description">{stagePlace.description}</p>
	{/if}

	{#if stageMapLayers.length > 1 || stagePois.length > 0}
		<div class="display-preference-row">
			{#if stageMapLayers.length > 1}
				<label class="display-mode-field">
					<span>{$_('mp.map_layer')}</span>
					<select value={selectedLayerId} on:change={(event) => dispatch('changeLayerId', (event.currentTarget as HTMLSelectElement).value)}>
						{#each stageMapLayers as layer (layer.id)}
							<option value={layer.id}>{layer.name}{layer.floor ? ` | ${$_('mp.floor', { values: { floor: layer.floor } })}` : ''}</option>
						{/each}
					</select>
				</label>
			{/if}
			{#if stagePois.length > 0}
				<label class="display-mode-field">
					<span>{$_('mp.poi_view')}</span>
					<select
						value={poiDisplayPreference}
						on:change={(event) =>
							dispatch('changePoiDisplayPreference', (event.currentTarget as HTMLSelectElement).value as MapPoiDisplayPreference)}
					>
						<option value="server">{$_('mp.poi_server')}</option>
						<option value="label">{$_('mp.poi_labels')}</option>
						<option value="pin">{$_('mp.poi_pins')}</option>
						<option value="both">{$_('mp.poi_both')}</option>
					</select>
				</label>
			{/if}
			<small class="display-mode-note">
				{#if stageMapLayers.length > 1}
					{$_('mp.showing', { values: { name: activeMapLayer?.name || $_('mp.selected_layer') } })}
					{#if stagePois.length > 0} | {/if}
				{/if}
				{#if stagePois.length > 0}
					{$_('mp.poi_note')}
					{/if}
			</small>
		</div>
	{/if}
{:else}
	<div class="compact-stage-toolbar">
		<div class="compact-stage-summary">
			<strong>{stagePlace?.name}</strong>
			<span>{stageMapLayers.length || (stagePlace?.mapImageUrl ? 1 : 0)} layer{(stageMapLayers.length || (stagePlace?.mapImageUrl ? 1 : 0)) === 1 ? '' : 's'}{#if allStagePois.length > 0} | {$_(allStagePois.length === 1 ? 'mp.poi_one' : 'mp.poi_other', { values: { count: allStagePois.length } })}{/if}</span>
		</div>
		<div class="compact-stage-controls">
			{#if stageMapLayers.length > 1}
				<label class="display-mode-field compact-display-mode-field">
					<span>{$_('message_content.layer_label')}</span>
					<select value={selectedLayerId} on:change={(event) => dispatch('changeLayerId', (event.currentTarget as HTMLSelectElement).value)}>
						{#each stageMapLayers as layer (layer.id)}
							<option value={layer.id}>{layer.name}{layer.floor ? ` | ${$_('mp.floor', { values: { floor: layer.floor } })}` : ''}</option>
						{/each}
					</select>
				</label>
			{/if}
			{#if surfaceHasCustom && surfaceHasOsm}
				<div class="w-seg" role="group" aria-label={$_('mp.surface_label')}>
					<button type="button" aria-pressed={surfaceMode === 'custom'} on:click={() => dispatch('changeSurfaceMode', 'custom')}>{$_('emoji_picker.filters.custom')}</button>
					<button type="button" aria-pressed={surfaceMode === 'osm'} on:click={() => dispatch('changeSurfaceMode', 'osm')}>OSM</button>
				</div>
			{/if}
		</div>
	</div>
{/if}
