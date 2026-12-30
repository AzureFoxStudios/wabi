<!-- Once around the clock: when somebody plays, and what is about at that hour. -->
<script lang="ts">
	import { _, locale } from 'svelte-i18n';
	import { untrack } from 'svelte';
	import { playerOf, roundsInDay } from './engine';
	import type { FlowRun } from './run.svelte';
	import { playTime, timeOfDay } from './words';

	let { run }: { run: FlowRun } = $props();

	const { doc } = untrack(() => run);
	/** Once around the clock, even when the map counts in weeks. */
	const whole = roundsInDay(doc);
	let width = $state(0);
	const lang = $derived($locale ?? 'en');
	const words = $derived({ say: $_, locale: lang });
	const inDay = $derived(run.moment % whole);
	const day = $derived(Math.floor(run.moment / whole));
	const percent = (round: number) => `${((round / whole) * 100).toFixed(2)}%`;

	const player = $derived(playerOf(doc, run.choices));
	const now = $derived(run.tape.net.visit?.[Math.floor(inDay)] ?? -1);
	const visits = $derived.by(() => {
		let last = -Infinity;
		let low = false;
		return (player?.visits ?? []).map((visit, v) => {
			const rounds = visit.does.reduce((sum, one) => sum + one.rounds, 0);
			const at = visit.at + rounds / 2;
			// Two names too close to stand side by side: the second goes a line lower.
			low = ((at - last) / whole) * width < 84 && !low;
			last = at;
			// A name at the very edge moves in; its dot stays where it is.
			const middle = (at / whole) * width;
			return { v, name: visit.name, at, low, nudge: Math.max(0, 34 - middle) - Math.max(0, middle + 34 - width), long: doc.round ? playTime((rounds * doc.round) / 60, words) : String(rounds), size: Math.min(26, 13 + Math.sqrt((rounds * (doc.round || 60)) / 60) * 1.5) };
		});
	});
	const lower = $derived(visits.some((visit) => visit.low));

	/** Bars that overlap get a line each. */
	function lanes(bars: readonly { from: number; to: number; name: string }[]) {
		const pieces = bars.flatMap((bar) => (bar.to > bar.from ? [{ ...bar, head: true }] : [{ from: bar.from, to: whole, name: bar.name, head: true }, { from: 0, to: bar.to, name: bar.name, head: false }]));
		const ends: number[] = [];
		const lane = new Map<string, number>();
		for (const piece of [...pieces].sort((a, b) => a.from - b.from)) {
			if (lane.has(piece.name)) continue;
			let i = ends.findIndex((end) => end <= piece.from);
			if (i < 0) i = ends.push(0) - 1;
			ends[i] = piece.to;
			lane.set(piece.name, i);
		}
		return { count: Math.max(1, ends.length), pieces: pieces.filter((piece) => piece.to > piece.from).map((piece) => ({ ...piece, lane: lane.get(piece.name) ?? 0 })) };
	}
	/** Rounds that take up so many pixels. Marks closer than that are one. */
	const across = (pixels: number) => (pixels / (width || 600)) * whole;
	const rows = $derived(
		doc.rows.map((row) => {
			if (row.of) {
				const { tape } = run;
				const i = tape.net.index.get(row.of) ?? -1;
				const marks: number[] = [];
				const apart = across(3);
				for (let f = 1; f < tape.frames; f++) {
					const at = tape.at[f] - 1;
					if (at < day * whole) continue;
					if (at >= (day + 1) * whole) break;
					const here = at - day * whole;
					if (marks.length && here - marks[marks.length - 1] < apart) continue;
					for (let e = tape.from[f]; e < tape.from[f + 1]; e++) {
						if (tape.what[e] < 0 || tape.net.to[tape.what[e]] !== i) continue;
						marks.push(here);
						break;
					}
				}
				return { ...row, kind: 'marks' as const, marks, count: 1, pieces: [] };
			}
			if (row.every) {
				// Too close together to tell apart: one long one, all day.
				const every = row.every < across(6) ? whole : row.every;
				const marks: number[] = [];
				for (let at = Math.ceil((day * whole) / every) * every - day * whole; at < whole; at += every) marks.push(at);
				// Less than once a day: a mark on the days it falls on.
				return { ...row, every, kind: every > whole ? ('marks' as const) : ('ticks' as const), marks, count: 1, pieces: [] };
			}
			return { ...row, kind: 'bars' as const, marks: [] as number[], ...lanes(row.bars) };
		})
	);

	const hours = $derived.by(() => {
		if (!doc.round) {
			const step = Math.max(1, Math.ceil(whole / (width < 420 ? 4 : 8)));
			return Array.from({ length: Math.floor(whole / step) + 1 }, (__, i) => ({ at: i * step, text: String(i * step) }));
		}
		const step = whole / (width < 420 ? 4 : 8);
		return Array.from({ length: width < 420 ? 5 : 9 }, (__, i) => ({ at: i * step, text: timeOfDay(doc, i * step, lang, true) }));
	});
	const jump = (event: MouseEvent) => {
		const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
		run.goTo(day * whole + Math.min(whole - 1, Math.max(0, ((event.clientX - box.left) / box.width) * whole)));
	};
</script>

<div class="day">
	{#if visits.length}
		<div class="row row--visits" class:is-low={lower}>
			<span class="label">{$_('flow.plays')}</span>
			<div class="track">
				{#each visits as visit (visit.v)}
					<button type="button" class="visit" class:is-now={now === visit.v} class:is-low={visit.low} style:left={percent(visit.at)} style:--nudge="{visit.nudge}px" onclick={() => run.goTo(day * whole + (player?.visits[visit.v].at ?? 0))}>
						<span class="visit__name">{visit.name}</span>
						<span class="visit__long">{visit.long}</span>
						<span class="visit__dot" style:--size="{visit.size}px"></span>
					</button>
				{/each}
			</div>
		</div>
	{/if}
	<div class="rows">
		<div class="lines" aria-hidden="true">{#each hours as hour (hour.at)}<i style:left={percent(hour.at)}></i>{/each}</div>
		{#each rows as row, r (r)}
			<div class="row">
				<span class="label">{row.name}</span>
				<div class="track track--{row.kind}" style:--lanes={row.count}>
					{#if row.kind === 'bars'}
						{#each row.pieces as piece, i (i)}
							<span class="bar" class:is-now={inDay >= piece.from && inDay < piece.to} style:left={percent(piece.from)} style:width={percent(piece.to - piece.from)} style:--lane={piece.lane} title={piece.name}>{piece.head ? piece.name : ''}</span>
						{/each}
					{:else if row.kind === 'ticks'}
						{#each row.marks as at (at)}<span class="tick" class:is-now={inDay >= at && inDay < at + row.every!} style:left={percent(at)} style:width="calc({percent(Math.min(row.every!, whole - at))} - 3px)"></span>{/each}
					{:else}
						{#each row.marks as at, i (i)}<span class="mark" class:is-past={inDay >= at} style:left={percent(at)}></span>{/each}
					{/if}
				</div>
			</div>
		{/each}
		<div class="row row--clock">
			<span class="label"></span>
			<div class="track" bind:clientWidth={width}>
				{#each hours as hour, i (hour.at)}<span class="hour" class:is-first={i === 0} class:is-last={i === hours.length - 1} style:left={percent(hour.at)}>{hour.text}</span>{/each}
			</div>
		</div>
		<!-- Pointer only: the slider under the clock does the same from the keyboard. -->
		<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
		<div class="glass" onclick={jump}><span class="needle" style:left={percent(inDay)}></span></div>
	</div>
</div>

<style>
	.day {
		--label: 104px;
		container-type: inline-size;
		display: grid;
		gap: 6px;
		color: var(--w-text);
		font: var(--w-t-small);
	}
	.rows {
		position: relative;
		display: grid;
		gap: 5px;
		padding-top: 4px;
	}
	.row {
		display: grid;
		grid-template-columns: var(--label) minmax(0, 1fr);
		align-items: center;
	}
	.lines {
		position: absolute;
		inset: 0 0 20px var(--label);
	}
	.lines i {
		position: absolute;
		top: 0;
		bottom: 0;
		width: 1px;
		margin-left: -0.5px;
		background: var(--w-line);
	}
	.label {
		padding-inline-end: 10px;
		overflow-wrap: anywhere;
	}
	.track {
		position: relative;
		height: 16px;
	}
	.row--visits {
		align-items: end;
	}
	.row--visits .track {
		height: 66px;
	}
	.row--visits .label {
		padding-bottom: 5px;
	}
	.row--visits.is-low .track {
		height: 98px;
	}
	.visit {
		position: absolute;
		bottom: 0;
		display: grid;
		justify-items: center;
		width: 84px;
		margin: 0 0 0 -42px;
		padding: 0;
		border: 0;
		background: none;
		color: var(--w-text);
		font: var(--w-t-small);
		line-height: 16px;
		cursor: pointer;
	}
	.is-low .visit:not(.is-low) .visit__long {
		margin-bottom: 32px;
	}
	.visit__name,
	.visit__long {
		transform: translateX(var(--nudge));
	}
	.visit__long {
		color: var(--w-mute);
		font-size: calc(12px * var(--w-fs));
	}
	.visit__dot {
		display: grid;
		place-items: center;
		height: 28px;
	}
	.visit__dot::before {
		content: '';
		box-sizing: border-box;
		width: var(--size);
		height: var(--size);
		border: 1.7px solid var(--w-text);
		border-radius: 50%;
		background: var(--flow-fill);
		transition: background var(--w-dur-2) var(--w-ease);
	}
	.visit.is-now .visit__dot::before {
		border: 3px solid var(--flow-1);
		background: color-mix(in srgb, var(--flow-1) 30%, var(--flow-paper));
	}
	.visit:focus-visible {
		outline: 2px solid var(--flow-1);
		border-radius: var(--radius-md);
	}
	.track--bars {
		height: calc(var(--lanes) * 21px);
	}
	.bar {
		position: absolute;
		top: calc(var(--lane) * 21px);
		box-sizing: border-box;
		height: 18px;
		padding: 0 7px;
		overflow: hidden;
		border-radius: 4px;
		background: color-mix(in srgb, var(--flow-2) 34%, var(--flow-paper));
		box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--flow-2) 65%, var(--flow-paper));
		font-size: calc(12px * var(--w-fs));
		line-height: 18px;
		text-overflow: ellipsis;
		white-space: nowrap;
		transition: background var(--w-dur-2) var(--w-ease);
	}
	.bar.is-now {
		background: color-mix(in srgb, var(--flow-2) 46%, var(--flow-paper));
		box-shadow: inset 0 0 0 2px var(--flow-2);
	}
	.tick {
		position: absolute;
		top: 1px;
		height: 14px;
		border-radius: 3px;
		background: color-mix(in srgb, var(--w-text) 20%, var(--flow-paper));
	}
	.tick.is-now {
		background: color-mix(in srgb, var(--w-text) 44%, var(--flow-paper));
	}
	.mark {
		position: absolute;
		top: 3px;
		width: 10px;
		height: 10px;
		margin-left: -5px;
		box-sizing: border-box;
		border: 1.7px solid var(--flow-1);
		border-radius: 50%;
	}
	.mark.is-past {
		background: var(--flow-1);
	}
	.hour {
		position: absolute;
		transform: translateX(-50%);
		color: var(--w-mute);
		font-size: calc(12px * var(--w-fs));
		white-space: nowrap;
	}
	.hour.is-first {
		transform: none;
	}
	.hour.is-last {
		transform: translateX(-100%);
	}
	.glass {
		position: absolute;
		inset: 0 0 0 var(--label);
		cursor: ew-resize;
	}
	.needle {
		position: absolute;
		top: 0;
		bottom: 18px;
		width: 2px;
		margin-left: -1px;
		border-radius: 1px;
		background: var(--w-text);
	}
	@container (max-width: 470px) {
		.row {
			grid-template-columns: minmax(0, 1fr);
			gap: 2px;
		}
		.row--visits .label,
		.row--clock .label {
			display: none;
		}
		:is(.glass, .lines) {
			inset-inline-start: 0;
		}
		/* The line for now goes behind the names. */
		.label {
			position: relative;
			z-index: 1;
			justify-self: start;
			background: var(--flow-paper);
			pointer-events: none;
			color: var(--w-mute);
			font-size: calc(12px * var(--w-fs));
		}
		.track:not(.track--bars) {
			height: 16px;
		}
		.row--visits .track {
			height: 66px;
		}
		.row--visits.is-low .track {
			height: 98px;
		}
	}
</style>
