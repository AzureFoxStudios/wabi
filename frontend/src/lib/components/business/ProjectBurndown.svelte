<!--
	Estimated work remaining, drawn from the project's recorded card changes. Hours are for
	people's planning only; the note above the chart says so.
-->
<script lang="ts">
	import { _, dateLocale } from '$lib/i18n';
	import { projectBurndown, type BurnRevision } from '$lib/business/projectBurndown';
	import Notice from '$lib/components/ui/Notice.svelte';

	let { history, error = '' }: { history: BurnRevision[]; error?: string } = $props();

	const LEFT = 30, WIDTH = 640, BASE = 160, HEIGHT = 130;
	const burn = $derived(projectBurndown(history));
	const maxBurn = $derived(Math.max(60, ...burn.map((point) => Math.max(point.scopeMinutes, point.remainingMinutes))));
	const start = $derived(burn[0]?.at ?? 0);
	const end = $derived(Math.max(start + 1, burn.at(-1)?.at ?? 0));
	const last = $derived(burn.at(-1));

	function line(pick: (point: (typeof burn)[number]) => number): string {
		return burn
			.map((point, i) => `${i ? 'L' : 'M'}${LEFT + ((point.at - start) / (end - start)) * WIDTH},${BASE - (pick(point) / maxBurn) * HEIGHT}`)
			.join(' ');
	}
	const hours = (minutes = 0) => (minutes / 60).toFixed(1);
</script>

<section class="burn" aria-label={$_('spb.burn_aria')}>
	<header>
		<h3>{$_('spb.burn_title')}</h3>
		<p>{$_('spb.burn_desc')} {$_('spb.burn_note')}</p>
	</header>
	{#if error}
		<Notice title={error} />
	{:else if burn.length}
		<svg viewBox="0 0 700 195" role="img" aria-label={$_('spb.burn_svg_aria')}>
			<path d="M30 30V160H670" class="axis" />
			<path d={line((point) => point.scopeMinutes)} class="scope" />
			<path d={line((point) => point.remainingMinutes)} class="remaining" />
			<text x="30" y="20">{$_('spb.hours_value', { values: { h: hours(maxBurn) } })}</text>
			<text x="30" y="185">{new Date(start).toLocaleDateString($dateLocale)}</text>
			<text x="670" y="185" text-anchor="end">{new Date(end).toLocaleDateString($dateLocale)}</text>
		</svg>
		<ul>
			<li><span class="key key--remaining" aria-hidden="true"></span>{$_('spb.remaining_value', { values: { h: hours(last?.remainingMinutes) } })}</li>
			<li><span class="key key--scope" aria-hidden="true"></span>{$_('spb.scope_value', { values: { h: hours(last?.scopeMinutes) } })}</li>
			<li>{$_('spb.unestimated', { values: { n: last?.unestimated ?? 0 } })}</li>
		</ul>
	{:else}
		<p class="empty">{$_('spb.history_empty')}</p>
	{/if}
</section>

<style>
	.burn { padding: 4px var(--w-gutter) 20px; border-bottom: var(--w-bw) solid var(--w-line); }
	h3 { margin: 0; color: var(--w-text); font: var(--w-t-subhead); }
	p { max-width: 72ch; margin: 4px 0 0; color: var(--w-mute); font: var(--w-t-small); }
	.empty { margin-top: 12px; }
	svg { display: block; width: 100%; max-width: 760px; max-height: 190px; margin-top: 12px; }
	text { fill: var(--w-mute); font: 400 11px / 1 var(--w-mono); }
	path { fill: none; }
	.axis { stroke: var(--w-line-strong); }
	.remaining { stroke: var(--w-accent); stroke-width: 2; }
	.scope { stroke: var(--w-mute); stroke-dasharray: 5 4; }
	ul { display: flex; flex-wrap: wrap; gap: 4px 20px; margin: 8px 0 0; padding: 0; list-style: none; color: var(--w-mute); font: var(--w-t-mono); font-variant-numeric: tabular-nums; }
	li { display: inline-flex; align-items: center; gap: 8px; }
	.key { width: 14px; border-top: 2px solid var(--w-accent); }
	.key--scope { border-top: 1px dashed var(--w-mute); }
</style>
