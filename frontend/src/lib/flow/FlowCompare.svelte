<!-- The same map played by every kind of player, side by side. -->
<script lang="ts">
	import { _, locale } from 'svelte-i18n';
	import type { FlowRun } from './run.svelte';
	import { amount, percent, playTime } from './words';

	let { run }: { run: FlowRun } = $props();

	const { doc } = $derived(run);
	const lang = $derived($locale ?? 'en');
	const columns = $derived(doc.numbers.map((measure, k) => ({ measure, k })).filter(({ measure }) => !measure.as));
	$effect(() => {
		run.comparing = true;
	});
	const best = $derived(columns.map(({ k }) => Math.max(0, ...doc.players.map((player) => run.stats?.numbers[player.name]?.[k]?.value ?? 0).filter(Number.isFinite))));
	const minutes = (name: string) => {
		const rounds = doc.players.find((one) => one.name === name)!.visits.flatMap((visit) => visit.does).reduce((sum, one) => sum + one.rounds, 0);
		return doc.round ? playTime((rounds * doc.round) / 60, { say: $_, locale: lang }) : $_('flow.rounds', { values: { n: rounds } });
	};
</script>

<div class="compare">
	<table>
		<thead>
			<tr><th></th>{#each columns as { measure, k } (k)}<th>{measure.name}</th>{/each}</tr>
		</thead>
		<tbody>
			{#each doc.players as player (player.name)}
				{@const results = run.stats?.numbers[player.name]}
				<tr class:is-chosen={player.name === run.player}>
					<th scope="row">
						<button type="button" aria-pressed={player.name === run.player} onclick={() => run.choose({ player: player.name })}>{player.name}<small>{minutes(player.name)}</small></button>
					</th>
					{#each columns as { measure, k }, c (k)}
						{@const result = results?.[k]}
						<td>
							<b>{!result || (Number.isNaN(result.value) && !result.longer) ? '…' : result.longer ? $_('flow.not_reached') : measure.kind === 'chance' ? percent(result.value, lang) : amount(result.value, lang)}</b>
							<span class="bar" style:--part={best[c] && result && !Number.isNaN(result.value) ? result.value / best[c] : 0}></span>
						</td>
					{/each}
				</tr>
			{/each}
		</tbody>
	</table>
</div>

<style>
	.compare {
		overflow-x: auto;
	}
	.compare :is(th, td) {
		border: 0;
		font: var(--w-t-small);
		overflow-wrap: break-word;
	}
	.compare table {
		max-width: none;
		width: 100%;
		border-collapse: collapse;
		color: var(--w-text);
		font: var(--w-t-small);
		font-variant-numeric: tabular-nums;
	}
	.compare thead th {
		padding: 0 14px 6px 0;
		color: var(--w-mute);
		font-weight: 400;
		text-align: start;
		vertical-align: bottom;
	}
	.compare tbody tr {
		border-top: var(--w-bw) solid var(--w-line);
	}
	.compare tbody th {
		padding: 0;
		font-weight: 400;
		text-align: start;
	}
	.compare button {
		display: grid;
		width: 100%;
		margin: 0;
		padding: 7px 12px 7px 0;
		border: 0;
		background: none;
		color: inherit;
		font: var(--w-t-label-sm);
		text-align: start;
		cursor: pointer;
	}
	.compare button:hover {
		color: var(--flow-1);
	}
	.compare small {
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.compare td {
		min-width: 74px;
		padding: 7px 14px 7px 0;
	}
	.compare b {
		display: block;
		font-weight: 600;
	}
	.bar {
		display: block;
		width: calc(var(--part) * 100%);
		min-width: 2px;
		height: 5px;
		margin-top: 3px;
		border-radius: 3px;
		background: color-mix(in srgb, var(--w-text) 30%, var(--flow-paper));
		transition: width var(--w-dur-3) var(--w-ease);
	}
	.is-chosen .bar {
		background: var(--flow-1);
	}
	.is-chosen button {
		font-weight: 600;
	}
</style>
