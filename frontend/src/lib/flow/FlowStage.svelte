<!--
	A map with everything it has: day, visit, numbers, map, chart, comparison. On a page they stand
	below each other. In a chat there is one at a time, with the rest a tap away.
-->
<script lang="ts">
	import { _, locale } from 'svelte-i18n';
	import { untrack, type Snippet } from 'svelte';
	import FlowChart from './FlowChart.svelte';
	import FlowCompare from './FlowCompare.svelte';
	import FlowDay from './FlowDay.svelte';
	import FlowKey from './FlowKey.svelte';
	import FlowLoop from './FlowLoop.svelte';
	import FlowMap from './FlowMap.svelte';
	import FlowNumbers from './FlowNumbers.svelte';
	import FlowPlayBar from './FlowPlayBar.svelte';
	import FlowTry from './FlowTry.svelte';
	import { viewsOf, type FlowRun } from './run.svelte';
	import type { FlowViewName } from './types';
	import { clockWords } from './words';
	import { secondColor } from './look';
	import { appliedTheme } from '$lib/theme/roles';

	let { run, mode, actions, titled = true, view: chosen = $bindable(), trying: opened = $bindable() }: { run: FlowRun; mode: 'card' | 'page'; actions?: Snippet; titled?: boolean; view?: FlowViewName; trying?: boolean } = $props();

	const { doc } = untrack(() => run);
	const views = viewsOf(doc);
	const big: FlowViewName[] = views.filter((view) => view !== 'numbers');
	const canTry = doc.dials.length > 0 || doc.parts.some((part) => part.rule || part.planned);
	const trying = $derived(canTry && (opened ?? mode === 'page'));
	const tab = $derived<FlowViewName>(chosen && big.includes(chosen) ? chosen : !doc.show && big.includes('map') ? 'map' : big[0]);
	const names: Record<FlowViewName, string> = $derived({ numbers: '', day: doc.round ? $_('flow.view_day') : $_('flow.view_cycle', { values: { cycle: doc.cycle.name } }), loop: doc.loop?.name || $_('flow.view_loop'), map: $_('flow.map'), chart: $_('flow.view_chart'), compare: $_('flow.view_compare') });
	const shown = $derived(mode === 'page' ? views : views.filter((view) => view === 'numbers' || view === tab));
	const heading = (view: FlowViewName): string => (mode === 'card' ? (view === 'chart' ? doc.chart?.name ?? '' : '') : view === 'chart' ? doc.chart?.name || names.chart : view === (views.includes('numbers') ? 'numbers' : 'map') && big.length > 1 ? $_('flow.view_map') : view === 'map' || view === 'numbers' ? '' : names[view]);

	$effect(() => run.count());
</script>

<section class="flow flow--{mode}" class:flow--swap={secondColor($appliedTheme) === 'warn'} aria-label={doc.title || $_('flow.map')}>
	{#if titled || actions}
		<header>
			<div>
				{#if titled}
					<h3>{doc.title || $_('flow.map')}</h3>
					{#if doc.about}<div class="says">{doc.about}</div>{/if}
				{/if}
			</div>
			{@render actions?.()}
		</header>
	{/if}
	<div class="playbar"><FlowPlayBar {run} bind:trying={() => trying, (open) => (opened = open)} {canTry} /></div>
	{#if run.tape.cut}<div class="small">{$_('flow.cut', { values: { when: clockWords(doc, run.tape.rounds - 0.001, { say: $_, locale: $locale ?? 'en' }) } })}</div>{/if}
	{#if trying}<FlowTry {run} />{/if}
	{#if mode === 'card' && big.length > 1}
		<div class="tabs" role="group" aria-label={$_('flow.views')}>
			{#each big as view (view)}<button type="button" aria-pressed={tab === view} onclick={() => (chosen = view)}>{names[view]}</button>{/each}
		</div>
	{/if}
	{#each shown as view (view)}
		<div class="view view--{view}">
			{#if heading(view)}<h4>{heading(view)}</h4>{/if}
			{#if view === 'numbers'}<FlowNumbers {run} />
			{:else if view === 'day'}<FlowDay {run} />
			{:else if view === 'loop'}<FlowLoop {run} />
			{:else if view === 'map'}
				<FlowMap {run} />
				<div class="under"><FlowKey {doc} /></div>
			{:else if view === 'chart'}
				<div class="small">{$_(run.stats ? 'flow.chart_note' : 'flow.chart_note_one', { values: { n: run.stats?.runs ?? 1 } })}</div>
				<FlowChart {run} />
			{:else if view === 'compare'}<FlowCompare {run} />{/if}
		</div>
	{/each}
</section>

<style>
	.flow {
		--flow-paper: var(--w-bg);
		--flow-fill: color-mix(in srgb, var(--w-text) 5%, var(--flow-paper));
		--flow-line: var(--w-mute);
		--flow-1: var(--w-accent);
		--flow-2: color-mix(in srgb, var(--flow-second, var(--w-online)) 84%, var(--w-text));
		--flow-3: color-mix(in srgb, var(--w-seal) 84%, var(--w-text));
		--flow-4: color-mix(in srgb, var(--flow-fourth, var(--w-warn)) 84%, var(--w-text));
		--flow-alert: var(--w-warn);
		container: flow / inline-size;
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 16px;
		width: 100%;
		color: var(--w-text);
		/* A map looks the same in a message, a page and a note, whatever their text looks like. */
		font: var(--w-t-ui);
		letter-spacing: normal;
		text-align: start;
		text-transform: none;
		text-wrap: wrap;
		white-space: normal;
		word-break: normal;
		overflow-wrap: break-word;
		hyphens: manual;
	}
	.flow--swap {
		--flow-2: color-mix(in srgb, var(--flow-second, var(--w-warn)) 84%, var(--w-text));
		--flow-4: color-mix(in srgb, var(--flow-fourth, var(--w-online)) 84%, var(--w-text));
	}
	.flow--card {
		--flow-paper: var(--w-bg2);
		box-sizing: border-box;
		gap: 12px;
		padding: 14px 16px 16px;
		border: var(--w-bw) solid var(--w-line);
		border-radius: var(--radius-lg);
		background: var(--flow-paper);
	}
	.flow--page {
		gap: 28px;
	}
	.flow header {
		display: flex;
		align-items: start;
		justify-content: space-between;
		gap: 12px;
	}
	.flow :is(h3, h4) {
		letter-spacing: normal;
		text-wrap: balance;
	}
	.flow h3 {
		margin: 0;
		color: var(--w-text);
		font: var(--w-t-subhead);
	}
	.flow--page h3 {
		font: var(--w-t-heading);
	}
	.flow h4 {
		margin: 0 0 12px;
		color: var(--w-text);
		font: var(--w-t-subhead);
	}
	.says,
	.small {
		margin: 2px 0 0;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.flow h4 + .small {
		margin: -10px 0 8px;
	}
	.flow--page .playbar {
		position: sticky;
		top: 0;
		z-index: 2;
		margin: -8px 0;
		padding: 8px 0;
		background: var(--flow-paper);
	}
	/* On a page there is room to say loud and clear when all this is. */
	@container flow (min-width: 520px) {
		.flow--page .playbar :global(.clock strong) {
			font-size: calc(25px * var(--w-fs));
			line-height: calc(31px * var(--w-fs));
		}
	}
	.tabs {
		display: flex;
		flex-wrap: wrap;
		gap: 4px;
	}
	.tabs button {
		margin: 0;
		padding: 5px 11px;
		border: var(--w-bw) solid transparent;
		border-radius: 999px;
		background: none;
		color: var(--w-mute);
		font: var(--w-t-label-sm);
		cursor: pointer;
	}
	.tabs button:hover {
		color: var(--w-text);
	}
	.tabs button[aria-pressed='true'] {
		border-color: var(--w-line-strong);
		background: var(--flow-fill);
		color: var(--w-text);
	}
	.tabs button:focus-visible {
		outline: 2px solid var(--flow-1);
	}
	.view {
		min-width: 0;
	}
	.under {
		margin-top: 16px;
	}
	/* What travels, on the lines and in the key. */
	.flow :global(.tok) {
		stroke: var(--flow-paper);
		stroke-width: 1.5;
		fill: var(--w-text);
	}
	.flow :global(.tok--dot) {
		fill: var(--flow-1);
	}
	.flow :global(.tok--square) {
		fill: var(--flow-2);
	}
	.flow :global(.tok--triangle) {
		fill: var(--flow-3);
	}
	.flow :global(.tok--kite) {
		fill: var(--flow-4);
	}
	@media (pointer: coarse) {
		.tabs button {
			padding-block: 9px;
		}
	}
</style>
