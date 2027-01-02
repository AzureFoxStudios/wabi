<!-- The small sign of a kind of part, for the key and for buttons. -->
<script lang="ts">
	import { bar, FORM_OF, outline } from './signs';
	import type { PartKind } from './types';

	let { kind, planned = false }: { kind: PartKind; planned?: boolean } = $props();

	const [w, h] = $derived({ source: [7, 7], exit: [7, 7], step: [7, 8], chance: [8, 8], choice: [8, 8], rule: [8, 5], store: [7, 7], goal: [7, 7] }[kind]);
</script>

<svg width="18" height="18" viewBox="-9 -9 18 18" aria-hidden="true">
	<path class:is-planned={planned} d={outline(FORM_OF[kind], w, h, 'right')} />
	{#if kind === 'step'}<path d={bar(w, h, 'right')} />{/if}
</svg>

<style>
	svg {
		flex: none;
	}
	path {
		fill: none;
		stroke: currentColor;
		stroke-width: 1.6;
		stroke-linejoin: round;
	}
	.is-planned {
		stroke-dasharray: 5 3;
	}
</style>
