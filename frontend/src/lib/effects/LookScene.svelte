<script lang="ts">
	/*
		The picture behind a look, moving: a branch in the wind, a river, a wheel that goes round. The still
		picture stays underneath as the page background and is what everybody sees who asked for less motion.
	*/
	import { accessibilityReducedMotion } from '$lib/accessibility';
	import { currentTheme } from '$lib/theme/themeStore';
	import { isLook } from '$lib/theme/looks';
	import { mountScene } from './sceneRenderer';

	let host = $state<HTMLElement>();
	let systemReduced = $state(window.matchMedia('(prefers-reduced-motion: reduce)').matches);

	$effect(() => {
		const query = window.matchMedia('(prefers-reduced-motion: reduce)');
		const change = () => (systemReduced = query.matches);
		query.addEventListener('change', change);
		return () => query.removeEventListener('change', change);
	});

	const character = $derived($currentTheme.character);
	const moves = $derived(Boolean($currentTheme.look && !$currentTheme.look.still) && !systemReduced && !$accessibilityReducedMotion);
	// A string, so that a new theme object with the same picture does not start it over.
	const tones = $derived($currentTheme.look?.scene.join(' ') ?? '');

	$effect(() => {
		if (!host || !moves || !isLook(character)) return;
		return mountScene(host, character, tones.split(' '));
	});
</script>

<div class="look-scene" bind:this={host} aria-hidden="true"></div>

<style>
	/* Same layer as the ambient canvas and before it in the page: over the background, under the shell. */
	.look-scene {
		position: fixed;
		inset: 0;
		z-index: 0;
		pointer-events: none;
	}
	.look-scene :global(canvas) {
		display: block;
		width: 100%;
		height: 100%;
	}
	/* These two get solid panels and no scenery (styles/looks/material.css). */
	@media (prefers-contrast: more), (prefers-reduced-transparency: reduce) {
		.look-scene {
			display: none;
		}
	}
</style>
