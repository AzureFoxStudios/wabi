<!-- Play, the clock, what is being done, who is playing, and a slider through the whole run. -->
<script lang="ts">
	import { _, locale } from 'svelte-i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Select from '$lib/components/ui/Select.svelte';
	import { SPEEDS, type FlowRun } from './run.svelte';
	import { amount, clockWords } from './words';

	let { run, trying = $bindable(false), canTry }: { run: FlowRun; trying?: boolean; canTry: boolean } = $props();

	const { doc } = $derived(run);
	const lang = $derived($locale ?? 'en');
	const clock = $derived(clockWords(doc, run.round, { say: $_, locale: lang }));
	const says = $derived.by(() => {
		const { net } = run.tape;
		if (!net.doing) return '';
		const now = net.doing[Math.floor(run.round) % net.cycle];
		return now < 0 ? $_('flow.nobody_plays') : doc.doings[now].says || doc.doings[now].key;
	});
	const faster = () => (run.speed = SPEEDS[(SPEEDS.indexOf(run.speed as (typeof SPEEDS)[number]) + 1) % SPEEDS.length]);
</script>

<div class="bar" class:has-players={doc.players.length > 1}>
	<button type="button" class="w-ibtn play" aria-label={run.going ? $_('flow.pause') : $_('flow.play')} aria-pressed={run.going} onclick={() => run.toggle()}><Icon name={run.going ? 'pause' : 'play'} size={18} /></button>
	<div class="clock">
		<strong>{clock}</strong>
		{#if says}<span>{says}</span>{/if}
	</div>
	<div class="tools">
		{#if doc.players.length > 1}
			<Select ariaLabel={$_('flow.who_plays')} options={doc.players.map(({ name }) => ({ value: name, label: name }))} value={run.player} onchange={(player) => run.choose({ player })} />
		{/if}
		<button type="button" class="w-btn w-btn--quiet speed" aria-label={$_('flow.speed', { values: { n: amount(run.speed, lang) } })} onclick={faster}>{amount(run.speed, lang)}×</button>
		{#if canTry}<button type="button" class="w-ibtn" class:w-ibtn--dot={run.touched} aria-label={$_('flow.try')} title={$_('flow.try')} aria-expanded={trying} onclick={() => (trying = !trying)}><Icon name="sliders" size={18} /></button>{/if}
	</div>
	<input class="w-range slider" type="range" min="0" max={run.end} step={run.end / 1000} value={run.seconds} aria-label={$_('flow.where')} aria-valuetext={clock} oninput={(event) => (run.seconds = event.currentTarget.valueAsNumber)} />
</div>

<style>
	.bar {
		display: grid;
		grid-template-columns: auto minmax(0, 1fr) auto;
		align-items: center;
		gap: 4px 10px;
	}
	.play {
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: 50%;
	}
	.clock {
		display: grid;
		min-width: 0;
	}
	.bar strong {
		overflow: hidden;
		color: var(--w-text);
		font: 600 calc(17px * var(--w-fs)) / calc(22px * var(--w-fs)) var(--w-sans);
		font-variant-numeric: tabular-nums;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.clock span {
		overflow: hidden;
		color: var(--w-mute);
		font: var(--w-t-small);
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.tools {
		display: flex;
		align-items: center;
		gap: 4px;
	}
	.bar .speed {
		min-width: 40px;
		padding-inline: 8px;
		font: var(--w-t-label-sm);
		font-variant-numeric: tabular-nums;
	}
	.slider {
		grid-column: 1 / -1;
		width: 100%;
		margin: 0;
	}
	@container flow (max-width: 380px) {
		.has-players {
			grid-template-columns: auto minmax(0, 1fr);
		}
		.has-players .tools {
			grid-column: 1 / -1;
		}
		.has-players .speed {
			margin-inline-start: auto;
		}
	}
</style>
