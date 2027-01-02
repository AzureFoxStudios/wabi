<!--
	The graph that a shader was made with: its boxes, the wires between them, and every slider in its own box.
	Drag to move about, the wheel or two fingers to come closer. Nothing in it can be rewired: it is there to read and to turn.
-->
<script lang="ts">
	import { untrack } from 'svelte';
	import { writable } from 'svelte/store';
	import { _ } from '$lib/i18n';
	import { ZOOM_STEP, zoomGestures, zoomKey } from '$lib/zoom/gestures';
	import { stepped, type Step, type View } from '$lib/zoom/view';
	import ColorField from '../ui/ColorField.svelte';
	import Segmented from '../ui/Segmented.svelte';
	import Select from '../ui/Select.svelte';
	import Switch from '../ui/Switch.svelte';
	import ZoomButtons from '../ui/ZoomButtons.svelte';
	import { colorOf, hexOf, placesOf } from '$lib/shaders/knobWords';
	import type { Drawn, Knob } from '$lib/shaders/plan';
	import { valueIn, type KnobValues } from '$lib/shaders/shaderFile';
	import type { Graph, GraphNode } from '$lib/shaders/graph/graph';
	import { around, FINGER, firstView, HEAD, layWires, LINE, placeBoxes, ROW, sortOf, STRIP, TURN, type Placed } from '$lib/shaders/graph/place';

	interface Props {
		graph: Graph;
		knobs: Knob[];
		values: KnobValues;
		onturn: (name: string, value: number[]) => void;
		picked: ReadonlyMap<string, string>;
		/** What can stand in the place of a picture. */
		picturesFor: (knob: Knob) => { value: string; label: string }[];
		onpick: (name: string, value: string) => void;
		/** The box that something is wrong with. */
		wrong?: string;
	}
	let { graph, knobs, values, onturn, picked, picturesFor, onpick, wrong }: Props = $props();

	const AXES = ['x', 'y', 'z', 'w'];
	const LIMITS = { least: 0.1, most: 3 };
	const turn = window.matchMedia('(pointer: coarse)').matches ? FINGER : TURN;
	let which = $state('');
	let frame = $state<HTMLElement>();
	let width = $state(0), height = $state(0);
	let view = $state.raw<View>({ scale: 1, x: 0, y: 0 });
	/** What the pointer or the keyboard is at: its wires stand out. */
	let pointed = $state('');

	const part = $derived(graph.parts.find(({ name }) => name === which) ?? graph.parts[0]);
	const byName = $derived(new Map(knobs.map((knob) => [knob.name, knob])));
	const boxes = $derived(part ? placeBoxes(part, byName, turn) : []);
	const wires = $derived(part ? layWires(part, boxes) : []);
	const area = $derived(around(boxes, part?.frames ?? []));
	/** Of a big graph only what can be seen is there. A box with something to turn stays, so that Tab gets to it. */
	const sight = $derived({ left: -view.x / view.scale - 200, top: -view.y / view.scale - 200, right: (width - view.x) / view.scale + 200, bottom: (height - view.y) / view.scale + 200 });
	const many = $derived(boxes.length > 150);
	const near = $derived(!many ? boxes : boxes.filter((one) => one.knob || (one.x < sight.right && one.x + one.width > sight.left && one.y < sight.bottom && one.y + one.height > sight.top)));
	const lines = $derived(!many ? wires : wires.filter((one) => one.left < sight.right && one.right > sight.left && one.top < sight.bottom && one.bottom > sight.top));
	const wired = $derived(new Set(part?.wires.flatMap((wire) => [`${wire.to} in ${wire.into}`, `${wire.from} out ${wire.out}`]) ?? []));

	const scale = writable(1);
	$effect(() => scale.set(view.scale));
	const whole = () => { view = firstView(area, width, height); };
	const by = (factor: number) => { view = stepped(view, { factor, from: { x: width / 2, y: height / 2 }, to: { x: width / 2, y: height / 2 } }, LIMITS); };
	const zoom = { scale, closer: () => by(ZOOM_STEP), further: () => by(1 / ZOOM_STEP), whole };

	// Another part, or the first time that there is room: the whole of it. What is wrong comes to the middle.
	let fitted = '';
	$effect(() => {
		const name = part?.name ?? '', now = `${name} ${wrong ?? ''}`;
		if (!width || !height || fitted === now) return;
		untrack(() => {
			fitted = now;
			whole();
			const bad = boxes.find(({ node }) => node.id === wrong);
			if (bad) view = { ...view, x: width / 2 - (bad.x + bad.width / 2) * view.scale, y: height / 2 - (bad.y + bad.height / 2) * view.scale };
		});
	});
	$effect(() => { if (wrong) which = wrong.split('/')[0]; });

	/** It stays within reach: some of it is always to be seen. */
	function move(step: Step) {
		const next = stepped(view, step, LIMITS), keep = 60;
		view = { ...next, x: Math.min(width - keep - area.left * next.scale, Math.max(keep - area.right * next.scale, next.x)), y: Math.min(height - keep - area.top * next.scale, Math.max(keep - area.bottom * next.scale, next.y)) };
	}
	const WAYS: Record<string, [number, number]> = { ArrowLeft: [1, 0], ArrowRight: [-1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };
	function keys(event: KeyboardEvent) {
		if (event.target !== frame) return;
		const way = event.ctrlKey || event.metaKey || event.altKey ? undefined : WAYS[event.key], meant = way ? null : zoomKey(event);
		if (way) move({ factor: 1, from: { x: 0, y: 0 }, to: { x: way[0] * 80, y: way[1] * 80 } });
		else if (meant === 'in') by(ZOOM_STEP); else if (meant === 'out') by(1 / ZOOM_STEP); else if (meant === 'whole') whole(); else return;
		event.preventDefault();
	}
	/** The keyboard got to a slider that is out of sight. */
	function reach(event: FocusEvent) {
		const box = (event.target as Element).closest<HTMLElement>('[data-box]');
		pointed = box?.dataset.box ?? '';
		const one = boxes.find(({ node }) => node.id === pointed);
		if (!one || !(event.target as Element).matches(':focus-visible')) return;
		const left = one.x * view.scale + view.x, top = one.y * view.scale + view.y;
		if (left < 0 || top < 0 || left + one.width * view.scale > width || top + one.height * view.scale > height) view = { ...view, x: width / 2 - (one.x + one.width / 2) * view.scale, y: height / 2 - (one.y + one.height / 2) * view.scale };
	}
	const point = (event: PointerEvent) => { if (event.pointerType === 'mouse') pointed = (event.target as Element).closest<HTMLElement>('[data-box]')?.dataset.box ?? ''; };
	const fill = (value: number, min: number, max: number) => `--w-range-fill: ${Math.min(100, Math.max(0, ((value - min) / (max - min)) * 100))}%`;
	const nameOf = (node: GraphNode) => node.title || node.sort;
	function paint(canvas: HTMLCanvasElement, from: Drawn) {
		canvas.width = from.width;
		canvas.height = from.height;
		canvas.getContext('2d')?.putImageData(new ImageData(from.data as Uint8ClampedArray<ArrayBuffer>, from.width, from.height), 0, 0);
	}
</script>

{#snippet turner(box: Placed, knob: Knob)}
	{@const now = knob.kind === 'picture' ? [] : (valueIn(values, knob.name) ?? knob.start)}
	{#if knob.kind === 'number'}
		{#each now as value, at (at)}
			{@const name = now.length > 1 ? `${knob.name} ${AXES[at]}` : knob.name}
			<label class="turn" style:height="{turn}px">
				{#if now.length > 1}<span class="turn__axis">{AXES[at]}</span>{/if}
				<input type="range" class="w-range" min={knob.min} max={knob.max} step={knob.step} {value} style={fill(value, knob.min, knob.max)} aria-label={name}
					oninput={(event) => onturn(knob.name, now.map((old, n) => (n === at ? event.currentTarget.valueAsNumber : old)))} />
				<output>{value.toFixed(placesOf(knob.step))}</output>
			</label>
		{/each}
	{:else}
		<div class="turn" style:height="{turn}px">
			{#if knob.kind === 'switch'}<Switch controlled checked={now[0] !== 0} label={knob.name} onchange={(on: boolean) => onturn(knob.name, [on ? 1 : 0])} />
			{:else if knob.kind === 'color'}<ColorField label={knob.name} value={hexOf(now)} oninput={(hex) => onturn(knob.name, colorOf(hex, now))} />
			{:else if knob.kind === 'choice'}<Select ariaLabel={knob.name} options={knob.options.map((one) => ({ value: String(one.value), label: one.label }))} value={String(now[0])} onchange={(value: string) => onturn(knob.name, [Number(value)])} />
			{:else}<Select ariaLabel={nameOf(box.node)} options={picturesFor(knob)} value={picked.get(knob.name) ?? knob.own} onchange={(value: string) => onpick(knob.name, value)} />{/if}
		</div>
		{#if knob.kind === 'picture' && knob.drawn?.data instanceof Uint8ClampedArray}
			{#key knob.drawn}<canvas class="strip" style:height="{STRIP - 8}px" use:paint={knob.drawn} aria-hidden="true"></canvas>{/key}
		{/if}
	{/if}
{/snippet}

<div class="graph">
	<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions (the arrow keys move it, as the pointer does) -->
	<div class="field" bind:this={frame} bind:clientWidth={width} bind:clientHeight={height} role="group" aria-label={$_('shader.graph_move')} tabindex="0" data-own-arrows data-shader-graph={part?.name}
		use:zoomGestures={{ onstep: move }} onkeydown={keys} onfocusin={reach} onfocusout={() => (pointed = '')} onpointerover={point} onpointerleave={() => (pointed = '')}>
		<div class="sheet" style:transform="translate({view.x}px, {view.y}px) scale({view.scale})">
			{#each part?.frames ?? [] as one, at (at)}
				<div class="frame" style:left="{one.at[0]}px" style:top="{one.at[1]}px" style:width="{one.size[0]}px" style:height="{one.size[1]}px" style:--tint={one.tint}><span>{one.title}</span></div>
			{/each}
			<svg class="wires" width="1" height="1" aria-hidden="true">
				{#each lines as one (`${one.wire.from} ${one.wire.out} ${one.wire.to} ${one.wire.into}`)}
					<path d={one.path} class="wire {sortOf(one.kind)}" class:near={pointed !== '' && (one.wire.from === pointed || one.wire.to === pointed)} />
				{/each}
			</svg>
			{#each near as box (box.node.id)}
				{@const { node } = box}
				<div class="box" class:box--end={node.end} class:box--strange={node.strange} class:box--wrong={wrong === node.id} class:box--point={!box.rows && !node.words && !node.title}
					role="group" aria-label={nameOf(node)} data-box={node.id} style:left="{box.x}px" style:top="{box.y}px" style:width="{box.width}px" style:height="{box.height}px">
					{#if node.title || node.words}
						<div class="head" style:height="{HEAD}px" title={node.sort}>{nameOf(node)}</div>
						{#if node.holds || node.color}<div class="holds" style:height="{ROW}px">{#if node.color}<i style:background={node.color}></i>{/if}<span>{node.holds}</span></div>{/if}
						{#if box.knob}{@render turner(box, box.knob)}{/if}
						{#if box.lines.length}<pre style:line-height="{LINE}px">{box.lines.join('\n')}</pre>{/if}
					{/if}
					{#each node.ins as port, n (n)}
						<div class="port" style:top="{box.rows + n * ROW}px" style:height="{ROW}px">
							<i class="dot {sortOf(port.kind)}" class:full={wired.has(`${node.id} in ${n}`)}></i>{#if port.name}<span>{port.name}</span>{/if}{#if port.stands}<small>{port.stands}</small>{/if}
						</div>
					{/each}
					{#each node.outs as port, n (n)}
						<div class="port port--out" style:top="{box.rows + n * ROW}px" style:height="{ROW}px">
							{#if port.name}<span>{port.name}</span>{/if}<i class="dot {sortOf(port.kind)}" class:full={wired.has(`${node.id} out ${n}`)}></i>
						</div>
					{/each}
				</div>
			{/each}
		</div>
	</div>
	{#if graph.parts.length > 1}
		<div class="parts"><Segmented mode="pressed" label={$_('shader.graph_parts')} options={graph.parts.map(({ name }) => ({ value: name, label: name[0].toUpperCase() + name.slice(1).replaceAll('_', ' ') }))} value={part.name} onchange={(name: string) => (which = name)} /></div>
	{/if}
	<div class="close"><ZoomButtons {zoom} /></div>
</div>

<style>
	.graph { position: relative; overflow: clip; width: 100%; height: 100%; min-height: 0; border: var(--w-bw) solid var(--w-line); border-radius: var(--radius-md); background: var(--w-bg); }
	.field { position: absolute; inset: 0; overflow: clip; cursor: grab; }
	.field:active { cursor: grabbing; }
	.field:focus-visible { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	.sheet { position: absolute; top: 0; left: 0; width: 0; height: 0; transform-origin: 0 0; }
	.wires { position: absolute; overflow: visible; }
	.wire { fill: none; stroke: var(--kind); stroke-width: 2; }
	.wire.near { stroke-width: 3.5; }
	/* One colour for each kind of value, all of them as loud as the theme's own. */
	.number, .plain, .bool, .matrix { --kind: var(--w-mute); }
	.vector, .picture { --kind: var(--w-accent); }
	@supports (color: oklch(from red l c h)) {
		.bool { --kind: oklch(from var(--w-accent) l max(c, 0.09) calc(h + 140)); }
		.picture { --kind: oklch(from var(--w-accent) l max(c, 0.09) calc(h - 90)); }
		.matrix { --kind: oklch(from var(--w-accent) l max(c, 0.09) calc(h + 220)); }
	}
	.box { position: absolute; box-sizing: border-box; border: var(--w-bw) solid var(--w-line-strong); border-radius: var(--radius-sm); background: var(--w-raise); }
	.box--end { border-color: var(--w-accent); }
	.box--strange { border: 2px dashed var(--w-warn); }
	.box--wrong { border-color: var(--w-danger); outline: 2px solid var(--w-danger); }
	.box--point { border-radius: 99px; }
	.head { overflow: hidden; box-sizing: border-box; padding: 6px 12px 0; font: var(--w-t-label-sm); text-overflow: ellipsis; white-space: nowrap; }
	.holds { display: flex; align-items: center; gap: 6px; overflow: hidden; padding: 0 12px; color: var(--w-mute); font: var(--w-t-mono); white-space: nowrap; }
	.holds i { flex: none; width: 14px; height: 14px; border: var(--w-bw) solid var(--w-line-strong); border-radius: 3px; }
	.turn { display: flex; align-items: center; gap: 8px; box-sizing: border-box; min-width: 0; padding: 0 12px; }
	.turn .w-range { flex: 1; min-width: 0; }
	.turn output, .turn__axis { flex: none; color: var(--w-mute); font: var(--w-t-mono); font-variant-numeric: tabular-nums; }
	.turn output { min-width: 34px; text-align: end; }
	.turn :global(.w-select) { max-width: 100%; }
	.strip { display: block; box-sizing: border-box; width: calc(100% - 24px); margin: 0 12px 8px; border-radius: 3px; }
	pre { overflow: hidden; margin: 0 0 8px; padding: 0 12px; border: 0; background: none; color: var(--w-mute); font: var(--w-t-mono); font-size: 11px; tab-size: 2; white-space: pre; }
	.port { position: absolute; left: 0; display: flex; align-items: center; gap: 6px; max-width: 100%; color: var(--w-text); font: var(--w-t-caption); white-space: nowrap; }
	.port--out { right: 0; left: auto; }
	.port small { overflow: hidden; color: var(--w-faint); font: var(--w-t-mono); font-size: 10.5px; text-overflow: ellipsis; }
	.dot { flex: none; box-sizing: border-box; width: 10px; height: 10px; margin-left: -5px; border: 2px solid var(--kind); border-radius: 50%; background: var(--w-bg); }
	.port--out .dot { margin-right: -5px; margin-left: 0; }
	.dot.full { background: var(--kind); }
	.frame { position: absolute; box-sizing: border-box; border: var(--w-bw) solid var(--w-line); border-radius: var(--radius-md); background: color-mix(in srgb, var(--tint, var(--w-lift)) 35%, transparent); }
	.frame span { display: block; overflow: hidden; padding: 6px 12px; color: var(--w-mute); font: var(--w-t-label-sm); text-overflow: ellipsis; white-space: nowrap; }
	.parts { position: absolute; top: 8px; left: 8px; border-radius: var(--radius-sm); background: var(--w-bg); }
	.close { position: absolute; right: 8px; bottom: 8px; border: var(--w-bw) solid var(--w-line); border-radius: var(--radius-sm); background: var(--w-bg); }
</style>
