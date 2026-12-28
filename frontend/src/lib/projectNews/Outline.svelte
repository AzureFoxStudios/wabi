<!-- The paper under a post, a page, a picture or a small sign on one of them. It fills the box it is in. -->
<script lang="ts">
	import { SHAPES, type Shape } from './shapes';

	let { shape }: { shape: Shape } = $props();
	let w = $state(0);
	let h = $state(0);
	const d = $derived(w && h ? SHAPES[shape](w, h) : '');

	function measure(node: SVGSVGElement) {
		const read = () => { w = node.clientWidth; h = node.clientHeight; };
		read();
		const watch = new ResizeObserver(read);
		watch.observe(node);
		return { destroy: () => watch.disconnect() };
	}
</script>

<svg class="shape" aria-hidden="true" focusable="false" use:measure>
	{#if d}
		<path class="fill" {d} />
		<path class="ink" pathLength="1" {d} />
		{#if shape === 'sheet'}
			<path class="ink" pathLength="1" d="M9 0V{h}" />
			<path class="fold" d="M{w - 18} 0V16Q{w - 18} 18 {w - 16} 18H{w}Z" />
		{/if}
	{/if}
</svg>

<style>
	.shape { position:absolute; inset:0; width:100%; height:100%; overflow:visible; }
	.fill { fill:var(--paper, var(--w-lift)); }
	.ink { fill:none; stroke:var(--edge, var(--w-line-strong)); stroke-width:1.2; }
	.fold { fill:var(--w-raise); stroke:var(--edge, var(--w-line-strong)); stroke-width:1.2; stroke-linejoin:round; }
</style>
