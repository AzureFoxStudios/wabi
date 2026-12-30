<!-- How much was there, over the whole run. The line is the run you see; behind it is where most runs go. -->
<script lang="ts">
	import { _, locale } from 'svelte-i18n';
	import { untrack } from 'svelte';
	import { RANGE_POINTS } from './stats';
	import type { FlowRun } from './run.svelte';
	import { countAt, dayLines, frameAt, marksOf } from './tape';
	import { amount, capital, clockWords } from './words';

	let { run }: { run: FlowRun } = $props();

	const { doc } = untrack(() => run);
	const chart = doc.chart!;
	const nameOf = (id: string) => doc.parts.find((part) => part.id === id)?.name ?? id;
	const lang = $derived($locale ?? 'en');
	const uid = $props.id();

	let width = $state(0);
	let hover = $state<number | null>(null);
	const HEIGHT = 216;
	const TOP = 22;
	const BOTTOM = 22;
	const MOST_NAMED = 5;
	const lines = $derived(chart.parts.map((id) => ({ id, i: run.tape.net.index.get(id) ?? -1 })).filter((line) => line.i >= 0));
	const top = $derived.by(() => {
		let most = 1;
		for (const { i } of lines) for (let f = 0; f < run.tape.frames; f++) most = Math.max(most, countAt(run.tape, f, i));
		for (const range of run.stats?.range ?? []) most = Math.max(most, ...range.high);
		return most;
	});
	const grid = $derived.by(() => {
		const rough = (top * 1.08) / 4;
		const ten = 10 ** Math.floor(Math.log10(rough));
		const step = Math.max(1, [1, 2, 5, 10].map((n) => n * ten).find((n) => n >= rough) ?? rough);
		return { step, most: Math.ceil((top * 1.02) / step) * step };
	});
	const left = $derived(10 + amount(grid.most, lang).length * 7.5);
	const plot = $derived(Math.max(10, width - left - 6));
	const x = (round: number) => left + (round / run.tape.rounds) * plot;
	const y = (n: number) => TOP + (1 - n / grid.most) * (HEIGHT - TOP - BOTTOM);
	const f1 = (n: number) => n.toFixed(1);

	/** A staircase, with at most a few points per pixel: high and low of each column. */
	const paths = $derived(
		lines.map(({ i }) => {
			const { tape } = run;
			let d = `M${f1(x(0))} ${f1(y(countAt(tape, 0, i)))}`;
			let column = -1;
			let last = countAt(tape, 0, i);
			let low = last;
			let high = last;
			for (let f = 1; f < tape.frames; f++) {
				const n = countAt(tape, f, i);
				if (n === last) continue;
				const now = Math.floor(x(tape.at[f]) * 2);
				if (now !== column) {
					if (column >= 0 && low !== high) d += `V${f1(y(low))}V${f1(y(high))}V${f1(y(last))}`;
					d += `H${f1(now / 2)}`;
					column = now;
					low = Math.min(last, n);
					high = Math.max(last, n);
				}
				low = Math.min(low, n);
				high = Math.max(high, n);
				last = n;
				d += `V${f1(y(n))}`;
			}
			return `${d}H${f1(x(tape.rounds))}`;
		})
	);
	const bands = $derived(
		(run.stats?.range ?? []).map((range) => {
			if (!range.high.length) return '';
			const at = (k: number) => f1(x((k / RANGE_POINTS) * run.tape.rounds));
			return `M${range.high.map((n, k) => `${at(k)} ${f1(y(n))}`).join('L')}L${[...range.low].map((n, k) => [k, n] as const).reverse().map(([k, n]) => `${at(k)} ${f1(y(n))}`).join('L')}Z`;
		})
	);
	/** Several kinds of mark have a number each, with its name above the chart. A single kind has its name beside it, while there are few of them and it fits. */
	const kinds = $derived(chart.marks.filter((id) => run.tape.net.index.has(id)));
	const marks = $derived.by(() => {
		const { tape } = run;
		if (!lines.length) return [];
		const i = lines[0].i;
		let end = -Infinity;
		const last = new Map<string, number>();
		return marksOf(tape, chart.marks)
			.filter((mark) => {
				// Two of a kind on the same spot are one.
				const px = x(mark.round);
				if (px - (last.get(mark.part) ?? -Infinity) < 4) return false;
				last.set(mark.part, px);
				return true;
			})
			.map((mark) => {
				let high = 0;
				for (let f = mark.frame; f >= 0 && f > mark.frame - 4; f--) high = Math.max(high, countAt(tape, f, i));
				const text = nameOf(mark.part);
				const px = x(mark.round);
				const wide = text.length * 6.4 + 14;
				const flip = px + wide > width;
				let named = kinds.length < 2 && (flip ? px - wide > end : px > end + 2);
				// Not where the line itself runs through it.
				for (let f = mark.frame, on = flip ? -1 : 1; named && f >= 0 && f < tape.frames && Math.abs(x(tape.at[f]) - px) < wide; f += on) if (y(countAt(tape, f, i)) < y(high) - 3) named = false;
				if (named) end = flip ? px : px + wide;
				return { ...mark, x: px, y: y(high), text, named, flip };
			});
	});
	const keyed = $derived(kinds.length > 1 || marks.length > MOST_NAMED || (marks.length > 0 && !marks.some((mark) => mark.named)));
	const days = $derived.by(() => {
		const count = run.tape.rounds / doc.cycle.rounds;
		const byDay = doc.cycle.rounds > 1;
		const total = byDay ? count : run.tape.rounds;
		const fit = Math.max(2, Math.floor(plot / (width < 420 ? 40 : 46)));
		const step = Math.max(1, [1, 2, 5, 7, 10, 20, 25, 50, 100, 200, 500, 1000, 2000, 5000, 10_000].find((n) => total / n <= fit) ?? total);
		const list: { at: number; text: string; wide: number }[] = [];
		for (let k = 0; k < total - 1e-6; k += step) list.push({ at: byDay ? k * doc.cycle.rounds : k, wide: Math.min(step, total - k) * (byDay ? doc.cycle.rounds : 1), text: k === 0 && byDay ? (doc.cycle.name === 'day' ? $_('flow.day', { values: { n: 1 } }) : `${capital(doc.cycle.name, lang)} 1`) : String(byDay ? k + 1 : k) });
		return list;
	});

	const pointed = $derived(hover ?? run.round);
	const reading = $derived(lines.map(({ id, i }) => ({ name: nameOf(id), n: countAt(run.tape, frameAt(run.tape, pointed), i) })));
	const roundOf = (event: PointerEvent | MouseEvent) => {
		const box = (event.currentTarget as Element).getBoundingClientRect();
		return Math.min(run.tape.rounds, Math.max(0, ((event.clientX - box.left - left) / plot) * run.tape.rounds));
	};
	let table = $state(false);
	const sheet = $derived(table ? dayLines(run.tape, chart.parts[0], chart.marks, 366) : []);
</script>

{#snippet dot(part: string, past: boolean)}
	<g class="mark" class:is-past={past}>
		<circle r={kinds.length > 1 ? 7 : 4.2} />
		{#if kinds.length > 1}<text dy="0.35em" text-anchor="middle">{kinds.indexOf(part) + 1}</text>{/if}
	</g>
{/snippet}

<figure class="chart">
	<figcaption>
		<span>{clockWords(doc, doc.cycle.rounds > 1 ? Math.min(run.tape.rounds - 0.001, pointed) : pointed, { say: $_, locale: lang })}</span>
		{#each reading as line, k (line.name)}<span class="reading"><i class="stroke stroke--{k}"></i>{line.name} <b>{amount(line.n, lang)}</b></span>{/each}
		{#if keyed}{#each kinds as id (id)}<span class="reading"><svg width="16" height="16" viewBox="-8 -8 16 16" aria-hidden="true">{@render dot(id, true)}</svg>{nameOf(id)}</span>{/each}{/if}
	</figcaption>
	<div bind:clientWidth={width} style:height="{HEIGHT}px">
		{#if width > 0}
			<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
			<svg {width} height={HEIGHT} role="img" aria-labelledby="{uid}-what" onpointermove={(event) => (hover = event.pointerType === 'touch' ? null : roundOf(event))} onpointerleave={() => (hover = null)} onclick={(event) => run.goTo(roundOf(event))}>
				<title id="{uid}-what">{chart.name || chart.parts.map(nameOf).join(', ')}</title>
				{#each Array.from({ length: Math.round(grid.most / grid.step) + 1 }, (__, k) => k * grid.step) as n (n)}
					<path class="grid" d="M{left} {f1(y(n))}H{width - 6}" />
					<text class="axis" x={left - 7} y={y(n)} dy="0.35em" text-anchor="end">{amount(n, lang)}</text>
				{/each}
				{#each days as day (day.at)}<text class="axis" x={x(day.at + day.wide / 2)} y={HEIGHT - 4} text-anchor="middle">{day.text}</text>{/each}
				{#each bands as d, k (k)}<path class="band band--{k}" {d} />{/each}
				{#each paths as d, k (k)}<path class="line line--{k}" {d} />{/each}
				{#each marks as mark (`${mark.frame} ${mark.part}`)}
					<g transform="translate({f1(mark.x)} {f1(mark.y)})"><title>{mark.text}</title>{@render dot(mark.part, mark.round <= run.round)}</g>
					{#if mark.named && !keyed}<text class="mark-name" x={mark.x + (mark.flip ? -8 : 8)} y={mark.y - 5} text-anchor={mark.flip ? 'end' : 'start'}>{mark.text}</text>{/if}
				{/each}
				<path class="now" d="M{f1(x(run.round))} {TOP - 8}V{HEIGHT - BOTTOM}" />
				{#if hover !== null}<path class="hover" d="M{f1(x(hover))} {TOP - 8}V{HEIGHT - BOTTOM}" />{/if}
			</svg>
		{/if}
	</div>
	<details bind:open={table}>
		<summary>{$_('flow.as_table')}</summary>
		{#if table}
			<div class="sheet">
				<table>
					<thead><tr><th>{doc.cycle.rounds <= 1 ? $_('flow.round') : doc.cycle.name === 'day' ? $_('flow.day_word') : capital(doc.cycle.name, lang)}</th><th>{$_('flow.came_in')}</th><th>{$_('flow.went_out')}</th><th>{$_('flow.left_over')}</th>{#if chart.marks.length}<th class="words">{$_('flow.got')}</th>{/if}</tr></thead>
					<tbody>
						{#each sheet as line (line.day)}
							<tr><td>{line.day}</td><td>{amount(line.got, lang)}</td><td>{amount(line.gone, lang)}</td><td>{amount(line.left, lang)}</td>{#if chart.marks.length}<td class="words">{line.marks.map((n, k) => (n ? `${nameOf(chart.marks[k])}${n > 1 ? ` ×${n}` : ''}` : '')).filter(Boolean).join(', ')}</td>{/if}</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{/if}
	</details>
</figure>

<style>
	.chart {
		display: grid;
		gap: 6px;
		margin: 0;
	}
	.chart figcaption {
		display: flex;
		flex-wrap: wrap;
		gap: 2px 16px;
		color: var(--w-mute);
		font: var(--w-t-small);
		font-variant-numeric: tabular-nums;
	}
	.chart figcaption b {
		color: var(--w-text);
		font-weight: 600;
	}
	.reading {
		display: inline-flex;
		align-items: center;
		gap: 6px;
	}
	.stroke {
		width: 14px;
		border-top: 2.5px solid var(--flow-1);
	}
	.stroke--1 {
		border-top: 2.5px dashed var(--flow-2);
	}
	.stroke--2 {
		border-top: 2.5px dotted var(--flow-3);
	}
	.stroke--3 {
		border-top: 2.5px double var(--flow-4);
	}
	figcaption svg {
		flex: none;
	}
	div > svg {
		display: block;
		cursor: crosshair;
		touch-action: pan-y;
	}
	.grid {
		stroke: var(--w-line);
		stroke-width: 1;
	}
	.axis {
		fill: var(--w-mute);
		font: 400 calc(12px * var(--w-fs)) / 1 var(--w-sans);
		font-variant-numeric: tabular-nums;
	}
	.line {
		fill: none;
		stroke: var(--flow-1);
		stroke-width: 2;
		stroke-linejoin: round;
	}
	.line--1 {
		stroke: var(--flow-2);
		stroke-dasharray: 7 4;
	}
	.line--2 {
		stroke: var(--flow-3);
		stroke-dasharray: 2 4;
	}
	.line--3 {
		stroke: var(--flow-4);
		stroke-dasharray: 10 3 2 3;
	}
	.band {
		fill: color-mix(in srgb, var(--flow-1) 13%, transparent);
	}
	.band--1 {
		fill: color-mix(in srgb, var(--flow-2) 13%, transparent);
	}
	.band--2 {
		fill: color-mix(in srgb, var(--flow-3) 13%, transparent);
	}
	.band--3 {
		fill: color-mix(in srgb, var(--flow-4) 13%, transparent);
	}
	.mark circle {
		fill: var(--flow-paper);
		stroke: var(--flow-1);
		stroke-width: 2;
	}
	.mark text {
		fill: var(--w-text);
		font: 600 10px / 1 var(--w-sans);
	}
	.mark.is-past circle {
		fill: var(--flow-1);
	}
	.mark.is-past text {
		fill: var(--flow-paper);
	}
	.mark-name {
		fill: var(--w-text);
		stroke: var(--flow-paper);
		stroke-width: 4;
		paint-order: stroke;
		font: 500 calc(12px * var(--w-fs)) / 1 var(--w-sans);
	}
	.now {
		stroke: var(--w-text);
		stroke-width: 1.5;
	}
	.hover {
		stroke: var(--w-mute);
		stroke-width: 1;
		stroke-dasharray: 3 3;
	}
	.chart summary {
		width: fit-content;
		color: var(--w-mute);
		font: var(--w-t-small);
		cursor: pointer;
	}
	.sheet {
		max-height: 320px;
		margin-top: 8px;
		overflow: auto;
	}
	.chart table {
		width: 100%;
		border-collapse: collapse;
		color: var(--w-text);
		font: var(--w-t-small);
		font-variant-numeric: tabular-nums;
	}
	.chart :is(th, td) {
		padding: 5px 10px 5px 0;
		border-bottom: var(--w-bw) solid var(--w-line);
		text-align: start;
	}
	.chart th {
		color: var(--w-mute);
		font-weight: 500;
	}
</style>
