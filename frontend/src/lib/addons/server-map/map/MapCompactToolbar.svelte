<script lang="ts">
	import { _ } from '$lib/i18n';
	import ValueSuggestions from '$lib/suggestions/ValueSuggestions.svelte';
	import { formatMapPlaceMeta } from '../mapWorkspaceHelpers';
	import type { PlaceRecord } from '$lib/placeRegistry';

	let { searchQuery = $bindable(), compactPlaceSuggestions, activePlace, onselect }: {
		searchQuery: string;
		compactPlaceSuggestions: PlaceRecord[];
		activePlace: PlaceRecord | null;
		onselect: (place: PlaceRecord) => void;
	} = $props();
	let field = $state<HTMLInputElement>();
	const results = $derived(compactPlaceSuggestions.map(place => ({
		key: place.id, label: place.name, detail: formatMapPlaceMeta(place)
	})));

	function choose(id: string) {
		const place = compactPlaceSuggestions.find(entry => entry.id === id);
		if (!place) return;
		searchQuery = '';
		onselect(place);
	}
</script>

<div class="compact-map-toolbar">
	<label class="search-field compact-map-search">
		<span>{$_('mps.search_label')}</span>
		<input type="text" bind:this={field} bind:value={searchQuery} placeholder={$_('mct.placeholder')} autocomplete="off" />
	</label>
	<ValueSuggestions {field} {results} label={$_('mps.search_label')} onselect={choose} />
	{#if searchQuery.trim() && !results.length}
		<div role="status" class="compact-map-empty">{$_('mps.no_match')}</div>
	{:else if activePlace}
		<div class="compact-active-place">
			<strong>{activePlace.name}</strong>
			<span>{activePlace.description || formatMapPlaceMeta(activePlace)}</span>
		</div>
	{/if}
</div>
