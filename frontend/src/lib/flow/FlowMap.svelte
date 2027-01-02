<!-- The map itself: where things come from, where they gather and what they turn into. -->
<script lang="ts">
	import { _, locale } from 'svelte-i18n';
	import { untrack } from 'svelte';
	import FlowDrawing from './FlowDrawing.svelte';
	import FlowPart from './FlowPart.svelte';
	import type { Layout } from './layout';
	import { drawingOf, thingsOf } from './look';
	import { bar, outline, tokenPath, TOKENS, type Token } from './signs';
	import type { FlowRun } from './run.svelte';
	import { countAt, ruleIsOn } from './tape';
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
			note: (part) => (part.rule ? ruleWords(doc, part, tape.net.rules.find((rule) => tape.net.parts[rule.part].id === part.id)?.than ?? 0, choices, voice) : noteOf(doc, part, choices, voice, (link) => tape.net.share[tape.net.linkIndex.get(link) ?? -1])),
			wire: (i) => wireWords(doc, doc.links[i], choices, voice)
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

	const isOn = (id: string) => {
		const i = index.get(id);
		return i !== undefined && ruleIsOn(run.tape, run.frame, i);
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
		dim={(id) => id.includes('\n') && (run.choices.off ?? []).includes(id.split('\n')[0])}
	>
		{#snippet shape(one, placed)}
			{@const part = partOf.get(one.id)!}
			{@const off = part.kind === 'rule' && (run.choices.off ?? []).includes(part.id)}
			<path class={['body', part.planned && 'is-planned', off && 'is-off', open === one.id && 'is-open']} d={outline(one.form, placed.w, placed.h, placed.turn)} />
			{#if one.form === 'step'}<path class="body" d={bar(placed.w, placed.h, placed.turn)} />{/if}
			{#if part.kind === 'store' || part.kind === 'goal'}
				<text class="count" y={one.big && placed.label.side === 'inside' ? -5 : 0} dy="0.35em" text-anchor="middle">{amount(shown(one.id), voice.locale)}</text>
			{/if}
		{/snippet}
		{#snippet words(one, placed)}
			{@const part = partOf.get(one.id)!}
			{#if part.rule}
				<span class="flow-text flow-text--name rule-name">{one.name}</span>
				<span class="flow-text flow-text--note rule-name" class:is-on={isOn(one.id)}>{(run.choices.off ?? []).includes(one.id) ? $_('flow.off') : ruleWords(doc, part, count(one.id), run.choices, voice)}</span>
			{:else}
				<span class="flow-text flow-text--note big-name" style:margin-top="{placed.h * 0.69}px">{one.name}</span>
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
		fill: var(--flow-paper);
		stroke: var(--w-text);
		stroke-width: 1.6;
		stroke-linejoin: round;
	}
	.body.is-planned {
		stroke-dasharray: 5 3;
	}
	.body.is-off {
		opacity: 0.45;
	}
	.body.is-open {
		stroke: var(--flow-1);
		stroke-width: 2.4;
	}
	.count {
		fill: var(--w-text);
		font: 600 calc(20px * var(--w-fs)) / 1 var(--w-sans);
		font-variant-numeric: tabular-nums;
	}
	.map :global(.is-narrow .count) {
		font-size: calc(17px * var(--w-fs));
	}
	/* The rule is at work: its words say so, its box stays as it is. */
	.map :global(.rule-name.is-on) {
		color: var(--w-text);
	}
	.map :global(.big-name) {
		white-space: nowrap;
	}
	.map :global(.rule-name) {
		padding: 0 8px;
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
