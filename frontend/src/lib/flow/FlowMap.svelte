<!-- The map itself: where things come from, where they gather and what they turn into. -->
<script lang="ts">
	import { _, locale } from 'svelte-i18n';
	import { untrack } from 'svelte';
	import FlowDrawing from './FlowDrawing.svelte';
	import FlowPart from './FlowPart.svelte';
	import type { Layout } from './layout';
	import { drawingOf, outline, pie, thingsOf, tokenPath, TOKENS, type Token } from './look';
	import type { FlowRun } from './run.svelte';
	import { countAt, progressAt, ruleIsOn, secondsAt } from './tape';
	import { Traffic } from './traffic';
	import { amount, noteOf, ruleWords, wireWords } from './words';

	let { run }: { run: FlowRun } = $props();

	const { doc } = untrack(() => run);
	const voice = $derived({ say: $_, locale: $locale ?? 'en' });
	const things = thingsOf(doc);
	const tokenOf = (thing: string | undefined): Token => things.find((one) => one.name === thing?.toLowerCase())?.token ?? 'plain';
	const partOf = new Map(doc.parts.map((part) => [part.id, part]));
	const gone = $derived(new Set(doc.parts.filter((part) => run.choices.built && part.planned).map((part) => part.id)));

	const drawing = $derived.by(() => {
		const { choices, tape } = run;
		const all = drawingOf(doc, {
			note: (part) => (part.rule ? ruleWords(doc, part, tape.net.rules.find((rule) => tape.net.parts[rule.part].id === part.id)?.than ?? 0, choices, voice) : noteOf(doc, part, choices, voice)),
			wire: (i) => {
				const at = tape.net.linkIndex.get(doc.links[i].id);
				return wireWords(doc, doc.links[i], choices, voice, at === undefined ? undefined : tape.net.share[at]);
			}
		});
		return { shapes: all.shapes.filter((one) => !gone.has(one.id)), wires: all.wires.filter((one) => !gone.has(one.from) && !gone.has(one.to)) };
	});

	let layout = $state.raw<Layout | null>(null);
	let dots = $state<SVGGElement | null>(null);
	let traffic = $state.raw<Traffic | null>(null);
	/** Goes up whenever something lands or leaves. */
	let news = $state(0);
	let open = $state<string | null>(null);

	$effect(() => {
		const { tape } = run;
		if (!layout || !dots) return;
		const lines = new Map(layout.wires.map((wire) => [wire.id, wire]));
		const placed = layout.shapes;
		const group = dots.closest('.drawing')!;
		const next = new Traffic(
			tape,
			tape.net.links.map((link) => lines.get(link.id)),
			tape.net.links.map((link) => tokenOf(link.thing)),
			Object.fromEntries([...TOKENS, 'plain' as const].map((token) => [token, tokenPath(token)])) as Record<Token, string>,
			dots,
			(part) => {
				const id = tape.net.parts[part].id;
				group.querySelector(`[data-shape="${CSS.escape(id)}"]`)?.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.09)' }, { transform: 'scale(1)' }], { duration: 260, easing: 'ease-out' });
			}
		);
		next.middle = (part) => {
			const one = placed.get(tape.net.parts[part].id);
			return one ? [one.x, one.y] : [0, 0];
		};
		traffic = next;
		let frame = untrack(() => run.frame);
		const off = run.listen((seconds) => {
			const now = run.frame;
			if (now < frame || now - frame > 60) next.clear();
			else if (!run.calm) for (let f = frame + 1; f <= now; f++) next.launch(f);
			if (now !== frame) news++;
			frame = now;
			if (next.advance(seconds)) news++;
		});
		return () => {
			off();
			next.remove();
		};
	});

	const index = $derived(run.tape.net.index);
	const shown = (id: string): number => {
		void news;
		const i = index.get(id);
		return i === undefined ? 0 : (traffic?.shown(run.frame, i) ?? countAt(run.tape, run.frame, i));
	};
	const count = (id: string): number => run.countOf(id);

	/** Rounds in which each source gave something, to know how near the next one is. */
	const drips = $derived.by(() => {
		const { tape } = run;
		const found = new Map<number, number[]>();
		for (let f = 1; f < tape.frames; f++) {
			for (let e = tape.from[f]; e < tape.from[f + 1]; e++) {
				const l = tape.what[e];
				if (l < 0 || tape.net.parts[tape.net.from[l]].kind !== 'source') continue;
				const list = found.get(tape.net.from[l]) ?? found.set(tape.net.from[l], []).get(tape.net.from[l])!;
				if (list.at(-1) !== tape.at[f]) list.push(tape.at[f]);
			}
		}
		return found;
	});

	/** How full the edge of a part is, 0 to 1. Below 0: this one has nothing to fill. */
	function fills(id: string): number {
		const part = partOf.get(id)!;
		const { tape, frame, round } = run;
		const i = index.get(id);
		if (i === undefined) return -1;
		const { net } = tape;
		if (part.kind === 'store') {
			if (net.kinds[i]) return shown(id) / net.kinds[i];
			return Number.isFinite(net.limit[i]) ? shown(id) / net.limit[i] : -1;
		}
		if (part.kind === 'step') return net.takes[i] > 0 ? progressAt(tape, frame, i, round) : -1;
		if (part.kind === 'choice') {
			const price = tape.costs[i] >= 0 ? tape.table[frame * tape.width + tape.costs[i]] : 0;
			// What a store has saved up for it, or what a step has put down already.
			const from = net.ins[i].length ? net.parts[net.from[net.ins[i][0]]] : null;
			return price > 0 && from ? Math.min(1, (from.kind === 'store' ? shown(from.id) : tape.table[frame * tape.width + tape.paid[i]]) / price) : -1;
		}
		if (part.kind === 'rule') {
			const rule = net.rules.find((one) => one.part === i);
			return rule && rule.than > 0 && rule.when !== 'under' ? Math.min(1, count(id) / rule.than) : -1;
		}
		if (part.kind === 'source' && net.every[i] > 100) {
			const list = drips.get(i);
			if (!list?.length) return 0;
			let low = 0;
			let high = list.length;
			while (low < high) {
				const mid = (low + high) >> 1;
				if (list[mid] <= round) low = mid + 1;
				else high = mid;
			}
			if (low >= list.length) return 0;
			const from = secondsAt(tape.pace, low ? list[low - 1] : 0);
			const to = secondsAt(tape.pace, list[low]);
			return to > from ? (run.seconds - from) / (to - from) : 0;
		}
		return -1;
	}

	const isOn = (id: string) => {
		const i = index.get(id);
		return i !== undefined && ruleIsOn(run.tape, run.frame, i);
	};
	const slices = (id: string) => {
		const { net } = run.tape;
		const i = index.get(id);
		if (i === undefined) return [];
		return pie([...net.outs[i]].map((l) => net.share[l]), 1).map((slice) => ({ ...slice, token: tokenOf(net.links[net.outs[i][slice.slot]].thing) }));
	};
	const spoken = (id: string): string => {
		const part = partOf.get(id)!;
		if (part.rule) return `${part.name}. ${ruleWords(doc, part, count(id), run.choices, voice)}`;
		if (part.kind === 'store' || part.kind === 'goal' || part.kind === 'exit') return `${part.name}: ${amount(count(id), voice.locale)}`;
		return part.name;
	};
</script>

<div class="map">
	<FlowDrawing
		shapes={drawing.shapes}
		wires={drawing.wires}
		label={doc.title || $_('flow.map')}
		bind:layout
		bind:dots
		lit={(id) => id.includes('\n') && isOn(id.split('\n')[0])}
		dim={(id) => id.includes('\n') && (run.choices.off ?? []).includes(id.split('\n')[0])}
	>
		{#snippet shape(one, placed)}
			{@const part = partOf.get(one.id)!}
			{@const d = outline(one.form, placed.w, placed.h)}
			{@const full = fills(one.id)}
			{@const off = part.kind === 'rule' && (run.choices.off ?? []).includes(part.id)}
			<path class={['body', `body--${part.kind}`, part.planned && 'is-planned', off && 'is-off', part.kind === 'rule' && isOn(one.id) && 'is-on', open === one.id && 'is-open', (part.kind === 'store' || part.kind === 'goal') && shown(one.id) > 0 && 'has-some']} {d} />
			{#if full >= 0 && !off}
				<path class={['edge', part.kind === 'rule' && 'edge--rule', full >= 0.999 && part.kind !== 'source' && 'is-full']} {d} pathLength="100" stroke-dasharray="{(Math.min(1, full) * 100).toFixed(1)} 200" class:is-empty={full <= 0.002} />
			{/if}
			{#if part.kind === 'chance'}
				<g transform="scale({placed.h * 0.46})">
					{#each slices(one.id) as slice (slice.slot)}<path class="slice slice--{slice.token}" d={slice.d} />{/each}
				</g>
			{:else if part.kind === 'step'}
				<path class="sign" d="M-8 0H6M1 -5L6.5 0L1 5" transform="scale({layout?.scale ?? 1})" />
			{:else if part.kind === 'choice'}
				<path class="sign" d="M0 7V1M0 1L-6 -5M0 1L6 -5M-6 -5V-1.2M-6 -5H-2.2M6 -5V-1.2M6 -5H2.2" transform="scale({layout?.scale ?? 1})" />
			{:else if part.kind === 'exit'}
				<path class="sign" d="M-8 -5H8M-10 0H10M-8 5H8" transform="scale({layout?.scale ?? 1})" />
			{/if}
			{#if part.kind === 'store' || part.kind === 'goal'}
				<text class="count" class:count--big={one.big} y={one.big && placed.label.side === 'inside' ? -5 : 0} dy="0.35em" text-anchor="middle">{amount(shown(one.id), voice.locale)}</text>
			{/if}
		{/snippet}
		{#snippet words(one, placed)}
			{@const part = partOf.get(one.id)!}
			{#if part.rule}
				<span class="flow-text flow-text--name rule-name">{one.name}</span>
				<span class="flow-text flow-text--note rule-name">{(run.choices.off ?? []).includes(one.id) ? $_('flow.off') : ruleWords(doc, part, count(one.id), run.choices, voice)}</span>
			{:else}
				<span class="flow-text flow-text--note big-name" style:margin-top="{placed.h * 0.62}px">{one.name}</span>
			{/if}
		{/snippet}
		{#snippet over(drawn)}
			{#each drawing.shapes as one (one.id)}
				{@const placed = drawn.shapes.get(one.id)}
				{#if placed}
					<button
						type="button"
						class="touch"
						aria-label={spoken(one.id)}
						aria-expanded={open === one.id}
						style:left="{placed.x - Math.max(20, placed.w + 3)}px"
						style:top="{placed.y - Math.max(20, placed.h + 3)}px"
						style:width="{2 * Math.max(20, placed.w + 3)}px"
						style:height="{2 * Math.max(20, placed.h + 3)}px"
						onclick={() => (open = open === one.id ? null : one.id)}
					>
						{#if placed.label.side !== 'inside'}
							<!-- Its name is as good to tap as the shape. -->
							<span class="touch__name" style:left="{placed.label.x - placed.x + Math.max(20, placed.w + 3)}px" style:top="{placed.label.y - placed.y + Math.max(20, placed.h + 3)}px" style:width="{placed.label.w}px" style:height="{placed.label.h}px"></span>
						{/if}
					</button>
				{/if}
			{/each}
		{/snippet}
	</FlowDrawing>
	{#if open && partOf.has(open) && !gone.has(open)}
		{#key open}<FlowPart {run} part={partOf.get(open)!} onclose={() => (open = null)} />{/key}
	{/if}
</div>

<style>
	.body {
		fill: var(--flow-fill);
		stroke: var(--w-text);
		stroke-width: 1.7;
		stroke-linejoin: round;
		transition: fill var(--w-dur-3) var(--w-ease);
	}
	.body.has-some {
		fill: color-mix(in srgb, var(--flow-1) 13%, var(--flow-paper));
	}
	.body.is-planned {
		stroke-dasharray: 5 3.5;
	}
	.body.is-on {
		fill: color-mix(in srgb, var(--flow-alert) 15%, var(--flow-paper));
	}
	.body.is-off {
		opacity: 0.45;
	}
	.body.is-open {
		stroke: var(--flow-1);
		stroke-width: 2.4;
	}
	.edge {
		fill: none;
		stroke: var(--flow-1);
		stroke-width: 3.6;
		stroke-linejoin: round;
	}
	.edge.is-empty {
		opacity: 0;
	}
	.edge--rule.is-full {
		stroke: var(--flow-alert);
	}
	.sign {
		fill: none;
		stroke: var(--w-text);
		stroke-width: 1.8;
		stroke-linecap: round;
		stroke-linejoin: round;
	}
	.count {
		fill: var(--w-text);
		font: 600 calc(19px * var(--w-fs)) / 1 var(--w-sans);
		font-variant-numeric: tabular-nums;
	}
	.count--big {
		font-size: calc(25px * var(--w-fs));
	}
	.map :global(.is-narrow .count) {
		font-size: calc(17px * var(--w-fs));
	}
	.map :global(.is-narrow .count--big) {
		font-size: calc(21px * var(--w-fs));
	}
	.map :global(.big-name) {
		white-space: nowrap;
	}
	.map :global(.rule-name) {
		padding: 0 8px;
	}
	.slice {
		fill: color-mix(in srgb, var(--w-text) 28%, var(--flow-paper));
		stroke: var(--flow-paper);
		stroke-width: 0.1;
	}
	.slice--dot {
		fill: var(--flow-1);
	}
	.slice--square {
		fill: var(--flow-2);
	}
	.slice--triangle {
		fill: var(--flow-3);
	}
	.slice--kite {
		fill: var(--flow-4);
	}
	.touch {
		position: absolute;
		margin: 0;
		padding: 0;
		border: 0;
		border-radius: var(--radius-lg);
		background: none;
		cursor: pointer;
	}
	.touch__name {
		position: absolute;
	}
	.touch:focus-visible {
		outline: 2px solid var(--flow-1);
		outline-offset: 1px;
	}
</style>
