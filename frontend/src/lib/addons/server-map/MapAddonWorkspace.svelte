<script lang="ts">
	import { _ } from '$lib/i18n';
	import { onMount } from 'svelte';
	import { derived } from 'svelte/store';
	import MapWorkspace from './MapWorkspace.svelte';
	import FieldPilotWorkspace from './FieldPilotWorkspace.svelte';
	import { getFieldCapability } from '$lib/api/field';
	import { currentUser } from '$lib/socket';
	import { activeServerUrl } from '$lib/serverUrl';

	export let variant: 'compact' | 'full' | 'detached' = 'full';
	export let initialPlaceId: string | null = null;
	let activeView: 'map' | 'field' = 'map';
	let fieldAvailable = false;

	onMount(() => {
		if (variant !== 'full') return;
		let controller: AbortController | null = null;
		let scope = '';
		const unsubscribe = derived([activeServerUrl, currentUser], ([url, user]) => `${url}|${user?.dbUserId ?? 'signed-out'}`)
			.subscribe((nextScope) => {
				if (nextScope === scope) return;
				scope = nextScope;
				controller?.abort();
				controller = new AbortController();
				const requestController = controller;
				fieldAvailable = false;
				activeView = 'map';
				void getFieldCapability(requestController.signal)
					.then((enabled) => { if (controller === requestController) fieldAvailable = enabled; })
					.catch(() => { if (controller === requestController) fieldAvailable = false; });
			});
		return () => { controller?.abort(); unsubscribe(); };
	});
</script>

<div class="maps-addon-root">
	{#if variant === 'full' && fieldAvailable}
		<nav class="maps-views" aria-label={$_('map_addon.views_label')}>
			<button type="button" class:active={activeView === 'map'} aria-current={activeView === 'map' ? 'page' : undefined} on:click={() => (activeView = 'map')}>{$_('map_addon.maps')}</button>
			{#if fieldAvailable}<button type="button" class:active={activeView === 'field'} aria-current={activeView === 'field' ? 'page' : undefined} on:click={() => (activeView = 'field')}>{$_('map_addon.field_pilot')}</button>{/if}
		</nav>
	{/if}
	<div class="maps-addon-shell" class:compact={variant === 'compact'} class:inactive={activeView === 'field' && variant === 'full'}>
		<div class="map-surface">
			<MapWorkspace {variant} {initialPlaceId} />
		</div>

	</div>
	{#if variant === 'full' && fieldAvailable && activeView === 'field'}
		<div class="field-view"><FieldPilotWorkspace /></div>
	{/if}
</div>

<style>
	.maps-addon-root {
		display: flex;
		flex-direction: column;
		width: 100%;
		min-width: 0;
		height: 100%;
		min-height: 0;
	}
	.maps-views {
		display: flex;
		gap: 20px;
		padding-inline: 20px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.maps-views button {
		height: 40px;
		margin-bottom: calc(-1 * var(--w-bw));
		padding: 0;
		border: 0;
		border-bottom: 2px solid transparent;
		background: none;
		color: var(--w-mute);
		font: var(--w-t-label);
		cursor: pointer;
	}
	.maps-views button:hover,
	.maps-views button.active {
		color: var(--w-text);
	}
	.maps-views button.active {
		border-bottom-color: var(--w-sig);
	}
	.maps-addon-shell {
		display: flex;
		flex: 1;
		flex-direction: column;
		min-height: 0;
	}
	.maps-addon-shell.inactive {
		display: none;
	}
	.map-surface,
	.field-view {
		flex: 1;
		min-width: 0;
		min-height: 0;
	}
	.compact {
		overflow: auto;
	}
	.compact .map-surface {
		min-height: 320px;
	}
</style>
