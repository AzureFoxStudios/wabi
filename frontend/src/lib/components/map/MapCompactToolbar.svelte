<!-- Preserve the legacy event API without maintaining a second place picker. -->
<script lang="ts">
	import { createEventDispatcher } from 'svelte';
	import CompactToolbar from '$lib/addons/server-map/map/MapCompactToolbar.svelte';
	import type { PlaceRecord } from '$lib/placeRegistry';

	export let searchQuery: string;
	export let compactPlaceSuggestions: PlaceRecord[];
	export let activePlace: PlaceRecord | null;
	export let editorMode: 'view' | 'edit' | 'new';
	export let normalizedQuery: string;
	const dispatch = createEventDispatcher<{ selectPlace: PlaceRecord }>();
</script>

<CompactToolbar bind:searchQuery {compactPlaceSuggestions}
	activePlace={editorMode === 'view' && !normalizedQuery ? activePlace : null}
	onselect={place => dispatch('selectPlace', place)} />
