<!--
	Shapes, lines and words of a map, wherever the layout put them. The map and the visit both draw
	with this; what stands inside a shape comes from them.
-->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import { layOut, type Layout, type Placed, type Shape, type Wire } from './layout';
	import { measurer } from './measure';

	interface Props {
		shapes: Shape[];
		wires: Wire[];
		label: string;
		/** Lines that are lit, and lines to something that is not built. */
		lit?: (wire: string) => boolean;
		planned?: (wire: string) => boolean;
		dim?: (wire: string) => boolean;
		/** SVG around 0,0. */
		shape: Snippet<[Shape, Placed]>;
		/** Words of a shape. The usual two lines without it. */
		words?: Snippet<[Shape, Placed]>;
		/** Over everything: buttons, for a map that can be tapped. */
		over?: Snippet<[Layout]>;
		layout?: Layout | null;
		dots?: SVGGElement | null;
	}
	let { shapes, wires, label, lit = () => false, planned = () => false, dim = () => false, shape, words, over, layout = $bindable(null), dots = $bindable(null) }: Props = $props();

	let host = $state<HTMLElement | null>(null);
	let width = $state(0);
	let fonts = $state(0);
	const narrow = $derived(width > 0 && width < 430);

	$effect(() => {
		// Words are only as wide as they look once their font is there.
		let here = true;
		void document.fonts?.ready.then(() => here && fonts++);
		return () => (here = false);
	});

	$effect(() => {
		void fonts;
		void narrow;
		if (!host || width < 40) return;
		const { sizeOf, forget } = measurer(host);
		layout = layOut(shapes, wires, Math.floor(width), sizeOf);
		forget();
	});

	const tip = (one: { x: number; y: number; angle: number }) => `translate(${one.x.toFixed(1)} ${one.y.toFixed(1)}) rotate(${((one.angle * 180) / Math.PI).toFixed(1)})`;
</script>

<div class="drawing" class:is-narrow={narrow} role="group" aria-label={label} bind:this={host} bind:clientWidth={width} style:height="{Math.ceil(layout?.height ?? 160)}px">
	{#if layout}
		{@const drawn = layout}
		<svg width={drawn.width} height={Math.ceil(drawn.height)} aria-hidden="true">
			{#each drawn.wires as wire (wire.id)}
				<g class={['wire', `wire--${wire.kind}`, lit(wire.id) && 'is-lit', planned(wire.id) && 'is-planned', dim(wire.id) && 'is-dim']}>
					<path class="wire__line" d={wire.d} />
					<path class="wire__tip" d="M0 0L-9 -4.4Q-7.4 0 -9 4.4Z" transform={tip(wire.tip)} />
				</g>
			{/each}
			{#each shapes as one (one.id)}
				{@const placed = drawn.shapes.get(one.id)}
				{#if placed}
					<g transform="translate({placed.x.toFixed(1)} {placed.y.toFixed(1)})"><g data-shape={one.id}>{@render shape(one, placed)}</g></g>
				{/if}
			{/each}
		</svg>
		{#each drawn.wires as wire (wire.id)}
			{@const text = wires.find((one) => one.id === wire.id)?.label}
			{#if wire.label && text}
				<span class="flow-text flow-text--wire at" style:left="{wire.label.x - 1}px" style:top="{wire.label.y}px" style:width="{wire.label.w + 2}px">{text}</span>
			{/if}
		{/each}
		{#each shapes as one (one.id)}
			{@const placed = drawn.shapes.get(one.id)}
			{#if placed}
				{#if words && placed.label.side === 'inside'}
					<div class="at inside" style:left="{placed.x - placed.w}px" style:top="{placed.y - placed.h}px" style:width="{placed.w * 2}px" style:height="{placed.h * 2}px">{@render words(one, placed)}</div>
				{:else}
					<div class="at name name--{placed.label.side}" style:left="{placed.label.x - 1}px" style:top="{placed.label.y}px" style:width="{placed.label.w + 2}px">
						<span class="flow-text flow-text--name">{one.name}</span>
						{#if one.note}<span class="flow-text flow-text--note">{one.note}</span>{/if}
					</div>
				{/if}
			{/if}
		{/each}
		<!-- Above the words: the paper behind those must not cut what is on its way. -->
		<svg class="dots" width={drawn.width} height={Math.ceil(drawn.height)} aria-hidden="true"><g bind:this={dots}></g></svg>
		{@render over?.(drawn)}
	{/if}
</div>

<style>
	.drawing {
		position: relative;
		width: 100%;
		overflow: hidden;
	}
	svg {
		position: absolute;
		inset: 0;
		display: block;
		overflow: visible;
	}
	.dots {
		pointer-events: none;
	}
	.at {
		position: absolute;
		pointer-events: none;
	}
	.name {
		text-align: center;
	}
	.name--right {
		text-align: start;
	}
	.name--left {
		text-align: end;
	}
	.inside {
		display: grid;
		place-content: center;
		text-align: center;
	}
	.drawing :global(.flow-text) {
		display: block;
		text-wrap: balance;
		overflow-wrap: anywhere;
		color: var(--w-text);
		font: 500 calc(13px * var(--w-fs)) / calc(17px * var(--w-fs)) var(--w-sans);
	}
	/* The paper behind the words keeps a line from running through them. */
	.name,
	.at.flow-text--wire {
		border-radius: 4px;
		background: var(--flow-paper);
	}
	.drawing :global(:is(.flow-text--note, .flow-text--wire)) {
		color: var(--w-mute);
		font: 400 calc(12px * var(--w-fs)) / calc(15px * var(--w-fs)) var(--w-sans);
	}
	.drawing :global(.flow-text--wire) {
		text-align: center;
	}
	.is-narrow :global(.flow-text) {
		font-size: calc(12px * var(--w-fs));
		line-height: calc(15px * var(--w-fs));
	}
	.is-narrow :global(:is(.flow-text--note, .flow-text--wire)) {
		font-size: calc(11.5px * var(--w-fs));
		line-height: calc(14px * var(--w-fs));
	}
	.wire__line {
		fill: none;
		stroke: var(--flow-line);
		stroke-width: 1.6;
		transition: stroke var(--w-dur-2) var(--w-ease);
	}
	.wire__tip {
		fill: var(--flow-line);
		transition: fill var(--w-dur-2) var(--w-ease);
	}
	:is(.wire--hint, .wire--rule) .wire__line {
		stroke-width: 1.5;
		stroke-dasharray: 1.5 5;
		stroke-linecap: round;
	}
	.is-dim {
		opacity: 0.35;
	}
	.is-lit .wire__line {
		stroke: var(--flow-1);
	}
	.is-lit .wire__tip {
		fill: var(--flow-1);
	}
	.wire--rule.is-lit .wire__line {
		stroke: var(--flow-alert);
	}
	.wire--rule.is-lit .wire__tip {
		fill: var(--flow-alert);
	}
</style>
