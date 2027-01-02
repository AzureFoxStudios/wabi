<!-- The big numbers. Averages over many runs, so one lucky day does not make an economy. -->
<script lang="ts">
	import { _, locale } from 'svelte-i18n';
	import type { FlowRun } from './run.svelte';
	import type { Measure } from './types';
	import type { MeasureResult } from './stats';
	import { amount, percent } from './words';

	let { run }: { run: FlowRun } = $props();

	const lang = $derived($locale ?? 'en');
	const results = $derived(run.stats?.numbers[run.player] ?? null);
	const show = (measure: Measure, result: MeasureResult | undefined): string => {
		if (!result) return '…';
		if (result.longer) return $_('flow.not_reached');
		if (Number.isNaN(result.value)) return '…';
		return measure.kind === 'chance' ? percent(result.value, lang) : amount(result.value, lang);
	};
</script>

<dl class="numbers">
	{#each run.doc.numbers as measure, k (k)}
		{@const result = results?.[k]}
		<div class:is-long={result?.longer}>
			<dt>{measure.name}</dt>
			<dd>{show(measure, result)}</dd>
		</div>
	{/each}
</dl>

<style>
	.numbers {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 94px), 1fr));
		gap: 14px 12px;
		margin: 0;
	}
	.numbers div {
		display: flex;
		flex-direction: column-reverse;
		justify-content: flex-end;
	}
	.numbers dd {
		margin: 0;
		color: var(--w-text);
		font: 600 calc(26px * var(--w-fs)) / calc(31px * var(--w-fs)) var(--w-sans);
		font-variant-numeric: tabular-nums;
	}
	.is-long dd {
		font-size: calc(17px * var(--w-fs));
	}
	.numbers dt {
		color: var(--w-mute);
		font: 400 calc(13px * var(--w-fs)) / calc(19px * var(--w-fs)) var(--w-sans);
		text-wrap: balance;
	}
</style>
