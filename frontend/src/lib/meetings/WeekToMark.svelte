<!--
	The days somebody asked about, to mark when one can. Parts of the day for a thumb, single hours for who wants
	them. Only a mouse paints: a finger that moves over the page scrolls it, here as everywhere.
-->
<script lang="ts">
	import { _, currentLocale } from '$lib/i18n';
	import { daysOf, isEmpty, markedIn, momentOfHalf, mostIn, painted, PARTS, pressed, type Day, type Field, type Free, type Span } from './hours';

	let { span, free, others = [], named = true, byHour = false, nights = false, now, onchange, onnights }: {
		span: Span;
		free: Free;
		/** How many others could begin at each half hour. */
		others?: readonly number[];
		/** Dots for people, or a number when nobody is to see who. */
		named?: boolean;
		byHour?: boolean;
		nights?: boolean;
		now: number;
		onchange: (free: boolean[]) => void;
		/** Nights are out of the way until somebody wants them. */
		onnights: () => void;
	} = $props();

	const DOTS = 3;
	const locale = $derived($currentLocale ?? undefined);
	const write = (at: number, how: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, how).format(at);
	const hourOf = (hour: number) => new Date(2027, 0, 4, hour).getTime();
	/** Not `formatRange`: for an evening that ends at midnight it writes both dates out. */
	const fromTo = (from: number, to: number, how: Intl.DateTimeFormatOptions = { hour: 'numeric' }) => `${write(from, how)} – ${write(to, how)}`;

	/** "6–12": the word above says which 6. */
	const bare = (hour: number) => new Intl.DateTimeFormat(locale, { hour: 'numeric' }).formatToParts(hourOf(hour)).find((part) => part.type === 'hour')!.value;

	const parts = $derived(PARTS.filter((part) => nights || part !== 'night'));
	/** Asked from another clock, a day can have nothing but hours of the night: there is nothing to tap on it until those show. */
	const days = $derived.by(() => {
		const every = daysOf(span, now), some = every.filter((day) => parts.some((part) => !isEmpty(day.parts[part])));
		return some.length ? some : every;
	});
	const hours = $derived(Array.from({ length: 24 }, (_, hour) => hour).filter((hour) => nights || hour >= 6));
	/** Two weeks of single hours stand below each other. Asked from another clock there is one day more, and it stands with the others. */
	const atOnce = $derived(days.length % 7 === 1 ? 8 : 7);
	const weeks = $derived(Array.from({ length: Math.ceil(days.length / atOnce) }, (_, n) => days.slice(n * atOnce, (n + 1) * atOnce)));

	const long = (day: Day) => write(day.at, { weekday: 'long', day: 'numeric', month: 'long' });
	const name = (where: string, field: Field) => [where, mostIn(others, field) ? $_('meet.others_can', { values: { n: mostIn(others, field) } }) : ''].filter(Boolean).join(', ');
	const aria = { all: 'true', some: 'mixed', none: 'false' } as const;
	/** What is marked of a field that is not marked whole; more than one stretch is only hinted at. */
	function partly(field: Field): string {
		const marked = Array.from({ length: field.to - field.from }, (_, n) => field.from + n).filter((half) => free[half]);
		const [first, last] = [marked[0], marked[marked.length - 1]];
		if (last - first + 1 !== marked.length) return '…';
		const [from, to] = [momentOfHalf(span, first), momentOfHalf(span, last + 1)];
		return fromTo(from, to, { hour: 'numeric', ...(new Date(from).getMinutes() || new Date(to).getMinutes() ? { minute: '2-digit' } : {}) });
	}

	/** The mouse went down here, and what was marked before. */
	let painting: { week: Day[]; day: number; hour: number; before: Free; marks: boolean } | null = null;
	/** The click that follows a mouse going down has been dealt with. */
	let byMouse = false;
	function begin(event: PointerEvent, week: Day[], day: number, hour: number): void {
		byMouse = event.pointerType === 'mouse' && event.button === 0;
		if (!byMouse) return;
		painting = { week, day, hour, before: free, marks: markedIn(free, week[day].hours[hour]) !== 'all' };
		over(week, day, hour);
	}
	function over(week: Day[], day: number, hour: number): void {
		if (painting?.week !== week) return;
		const { before, marks } = painting;
		const between = (a: number, b: number) => Array.from({ length: Math.abs(a - b) + 1 }, (_, n) => Math.min(a, b) + n);
		const rows = between(painting.hour, hour);
		onchange(painted(before, between(painting.day, day).flatMap((one) => rows.map((row) => week[one].hours[row])), marks));
	}
	function click(field: Field): void {
		if (byMouse) byMouse = false;
		else onchange(pressed(free, [field]));
	}
</script>

<svelte:window onpointerup={() => (painting = null)} onpointercancel={() => (painting = null)} onblur={() => (painting = null)} />

{#snippet others_(field: Field)}
	{@const most = mostIn(others, field)}
	{#if most && named && most <= DOTS}<span class="dots" aria-hidden="true">{#each { length: most } as _dot, n (n)}<i></i>{/each}</span>
	{:else if most}<span class="count" aria-hidden="true">{most}</span>{/if}
{/snippet}

{#if byHour}
	{#each weeks as week (week[0].at)}
		<div class="hours" style:--days={week.length}>
			<span class="corner"></span>
			{#each week as day (day.at)}
				<button type="button" class="top" aria-label={long(day)} onclick={() => onchange(pressed(free, hours.map((hour) => day.hours[hour])))}>{write(day.at, { weekday: 'short' })}<small>{write(day.at, { day: 'numeric' })}</small></button>
			{/each}
			{#if !nights}<button type="button" class="more early" aria-label={$_('meet.nights_too')} onclick={onnights}>+ {$_('meet.part_night')}</button>{/if}
			{#each hours as hour (hour)}
				<span class="clock">{write(hourOf(hour), { hour: 'numeric' })}</span>
				{#each week as day, n (day.at)}
					{@const field = day.hours[hour]}
					{@const mark = markedIn(free, field)}
					<button type="button" class="hour {mark}" disabled={isEmpty(field)} aria-pressed={aria[mark]} aria-label={name(`${long(day)}, ${write(hourOf(hour), { hour: 'numeric' })}`, field)}
						onpointerdown={(event) => begin(event, week, n, hour)} onpointerenter={() => over(week, n, hour)} onclick={() => click(field)}>{@render others_(field)}</button>
				{/each}
			{/each}
		</div>
	{/each}
{:else}
	<div class="fields" style:--parts={parts.length} style:--rows={Math.max(7, Math.min(8, days.length))}>
		{#if nights}<span></span>{:else}<button type="button" class="top more" aria-label={$_('meet.nights_too')} onclick={onnights}>+ {$_('meet.part_night')}</button>{/if}
		{#each parts as part (part)}
			{@const n = PARTS.indexOf(part)}
			<button type="button" class="top" onclick={() => onchange(pressed(free, days.map((day) => day.parts[part])))}>{$_(`meet.part_${part}`)}<small>{bare(n * 6)}–{bare(n * 6 + 6)}</small></button>
		{/each}
		{#each days as day (day.at)}
			<span class="day">{write(day.at, { weekday: 'short' })} <small>{write(day.at, { day: 'numeric' })}</small></span>
			{#each parts as part (part)}
				{@const field = day.parts[part]}
				{@const mark = markedIn(free, field)}
				<button type="button" class="field {mark}" disabled={isEmpty(field)} aria-pressed={aria[mark]} aria-label={name(`${long(day)}, ${$_(`meet.part_${part}`)}`, field)} onclick={() => onchange(pressed(free, [field]))}>
					{#if mark === 'all'}✓{:else if mark === 'some'}{partly(field)}{/if}{@render others_(field)}
				</button>
			{/each}
		{/each}
	</div>
{/if}

<style>
	.fields { display:grid; grid-template-columns:minmax(3.4rem, auto) repeat(var(--parts), minmax(0, 1fr)); gap:7px; align-items:center; }
	.hours { display:grid; grid-template-columns:max-content repeat(var(--days), minmax(0, 1fr)); gap:2px; align-items:center; user-select:none; }
	.hours + .hours { margin-top:16px; }
	/* A finger on them scrolls; two quick taps are two taps and no zoom. */
	button { position:relative; display:grid; place-content:center; min-width:0; padding:0 4px; color:var(--w-text); background:transparent; border:1px solid var(--w-line-strong); border-radius:var(--w-r2, 6px); font:var(--w-t-small); text-align:center; cursor:pointer; touch-action:manipulation; }
	button:disabled { opacity:.3; cursor:default; }
	button:focus-visible { outline:2px solid var(--w-accent); outline-offset:1px; }
	.field { min-height:44px; }
	.hour { height:24px; border-color:var(--w-line); border-radius:3px; }
	.top { min-height:44px; border-style:dashed; line-height:1.25; }
	.more { border-color:transparent; color:var(--w-mute); }
	.early { grid-column:1 / -1; min-height:28px; }
	/* Which day it is stays in sight while the hours scroll. */
	.hours .top, .corner { position:sticky; top:0; z-index:1; border:0; border-radius:0; background:var(--w-bg); }
	.corner { align-self:stretch; }
	small { display:block; color:var(--w-mute); font-size:11px; white-space:nowrap; }
	.day { white-space:nowrap; }
	.day small { display:inline; }
	.clock { padding-inline-end:6px; color:var(--w-mute); font-size:11px; text-align:end; white-space:nowrap; }
	.all, .some { border-color:var(--w-ok); }
	.all { background:color-mix(in srgb, var(--w-ok) 38%, transparent); font-weight:600; }
	.some { background:color-mix(in srgb, var(--w-ok) 16%, transparent); }
	.dots, .count { position:absolute; inset-inline-end:5px; top:4px; }
	.dots { display:flex; gap:2px; }
	.dots i { width:5px; height:5px; border-radius:50%; background:currentColor; }
	.count { font-size:11px; line-height:1; }
	.hour .dots { inset:0; place-content:center; align-items:center; }
	.hour .count { inset:0; display:grid; place-content:center; }
	@media (pointer: coarse) { .hour { height:34px; } .early { min-height:44px; } }
	/* As high as the days leave room for; asked from another clock a week has eight. 350px is everything else on the sheet. */
	@media (max-width: 400px) { .fields .top { padding-inline:1px; font-size:12px; } }
	@media (max-width: 768px) { .fields { gap:4px 6px; } .field { min-height:clamp(32px, calc((100dvh - 350px) / var(--rows) - 4px), 48px); } }
</style>
