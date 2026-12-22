<script lang="ts">
	import { onDestroy } from 'svelte';
	import { _ } from '$lib/i18n';
	import { mapTokens, type MapToken } from './tokenStore';

	export let placeId: string | null = null;
	export let layerId: string | null = null;
	export let viewRotation = 0;

	let dragging: MapToken | null = null;
	let layerElement: HTMLElement | null = null;

	$: tokens = $mapTokens.filter((token) =>
		placeId && token.placeId === placeId && (!layerId || !token.layerId || token.layerId === layerId)
	);

	function beginDrag(event: PointerEvent, token: MapToken) {
		event.preventDefault();
		event.stopPropagation();
		if (Math.abs(viewRotation % 360) > 0.1) return;
		dragging = token;
		layerElement = (event.currentTarget as HTMLElement).parentElement;
		window.addEventListener('pointermove', drag);
		window.addEventListener('pointerup', endDrag, { once: true });
	}

	function drag(event: PointerEvent) {
		if (!dragging || !layerElement) return;
		const rect = layerElement.getBoundingClientRect();
		if (!rect.width || !rect.height) return;
		mapTokens.move(
			dragging.id,
			(event.clientX - rect.left) / rect.width,
			(event.clientY - rect.top) / rect.height
		);
	}

	function endDrag() {
		dragging = null;
		layerElement = null;
		window.removeEventListener('pointermove', drag);
	}

	onDestroy(() => window.removeEventListener('pointermove', drag));
</script>

{#each tokens as token (token.id)}
	<button
		type="button"
		class="map-token"
		class:dragging={dragging?.id === token.id}
		style={`left:${token.x * 100}%;top:${token.y * 100}%;--token-color:${token.color};--counter-rotation:${-viewRotation}deg`}
		title={Math.abs(viewRotation % 360) > 0.1 ? $_('map_token.reset_north', { values: { name: token.label } }) : $_('map_token.drag', { values: { name: token.label } })}
		on:pointerdown={(event) => beginDrag(event, token)}
		on:click|stopPropagation
	>
		<span class="token-glyph">{token.glyph}</span>
		<span class="token-label">{token.label}</span>
	</button>
{/each}

<style>
	.map-token {
		position: absolute;
		z-index: 8;
		display: flex;
		align-items: center;
		gap: 6px;
		padding: 2px 10px 2px 2px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--w-pill);
		background: var(--w-bg2);
		color: var(--w-text);
		font: var(--w-t-label-sm);
		transform: translate(-50%, -50%) rotate(var(--counter-rotation));
		cursor: grab;
		user-select: none;
		touch-action: none;
	}
	.map-token:active,
	.map-token.dragging {
		z-index: 12;
		cursor: grabbing;
	}
	.token-glyph {
		display: grid;
		place-items: center;
		width: 24px;
		height: 24px;
		border-radius: 50%;
		background: color-mix(in srgb, var(--token-color) 32%, var(--w-bg));
	}
	.token-label {
		max-width: 160px;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
</style>
