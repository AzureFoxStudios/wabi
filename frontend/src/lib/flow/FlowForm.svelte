<!-- The small picture of a kind of part, for the key and for buttons. -->
<script lang="ts">
	import { FORM_OF, outline } from './look';
	import type { PartKind } from './types';

	let { kind }: { kind: PartKind } = $props();

	const SIGNS: Partial<Record<PartKind, string>> = { step: 'M-3 0H3M1 -2L3 0L1 2', choice: 'M0 3V0L-2.6 -2.2M0 0L2.6 -2.2', exit: 'M-3.4 -2.2H3.4M-3.4 0H3.4M-3.4 2.2H3.4' };
	const box = $derived(kind === 'rule');
</script>

<svg width="20" height="18" viewBox="-10 -9 20 18" aria-hidden="true">
	<path d={outline(FORM_OF[kind], box ? 9 : 7.5, box ? 6 : 7.5)} />
	{#if kind === 'chance'}<path class="slice" d="M0 0L0 -3.6A3.6 3.6 0 0 1 2.1 2.9Z" />{:else if SIGNS[kind]}<path d={SIGNS[kind]} />{/if}
</svg>

<style>
	svg {
		flex: none;
	}
	path {
		fill: none;
		stroke: currentColor;
		stroke-width: 1.4;
		stroke-linecap: round;
		stroke-linejoin: round;
	}
	.slice {
		fill: currentColor;
		stroke: none;
	}
</style>
