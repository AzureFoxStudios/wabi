<!-- Numbers to turn and rules to switch off. Only for the one who turns them. -->
<script lang="ts">
	import { _, locale } from 'svelte-i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Switch from '$lib/components/ui/Switch.svelte';
	import type { FlowRun } from './run.svelte';
	import { amount } from './words';

	let { run }: { run: FlowRun } = $props();

	const uid = $props.id();
	const { doc } = $derived(run);
	const rules = $derived(doc.parts.filter((part) => part.rule));
	const planned = $derived(doc.parts.some((part) => part.planned) && doc.parts.some((part) => !part.planned && part.kind === 'source'));
	const lang = $derived($locale ?? 'en');
</script>

<div class="try">
	{#each doc.dials as dial, i (dial.name)}
		{@const value = run.choices.dials?.[dial.name] ?? dial.value}
		<div class="dial">
			<label for="{uid}-{i}">{dial.name}</label>
			<output for="{uid}-{i}">{amount(value, lang)}{dial.unit ? ` ${dial.unit}` : ''}</output>
			<input id="{uid}-{i}" class="w-range" type="range" min={dial.min} max={dial.max} step={dial.step} {value} oninput={(event) => run.turn(dial.name, event.currentTarget.valueAsNumber)} />
		</div>
	{/each}
	{#each rules as rule (rule.id)}
		<div class="switch"><span id="{uid}-{rule.id}">{rule.name}</span><Switch labelledby="{uid}-{rule.id}" checked={!(run.choices.off ?? []).includes(rule.id)} onchange={(on) => run.switchRule(rule.id, on)} /></div>
	{/each}
	{#if planned}
		<div class="switch"><span id="{uid}-built">{$_('flow.only_built')}</span><Switch labelledby="{uid}-built" checked={!!run.choices.built} onchange={(built) => run.choose({ built })} /></div>
	{/if}
	<div class="foot">
		<span>{$_('flow.only_you')}</span>
		{#if run.touched}<button type="button" class="w-btn w-btn--sm" onclick={() => run.putBack()}><Icon name="undo" size={16} />{$_('flow.put_back')}</button>{/if}
	</div>
</div>

<style>
	.try {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 210px), 1fr));
		gap: 12px 28px;
		align-items: center;
		color: var(--w-text);
		font: var(--w-t-ui);
	}
	.dial {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto;
		gap: 2px 12px;
	}
	.dial input {
		grid-column: 1 / -1;
		width: 100%;
		margin: 0;
	}
	.try output {
		font-variant-numeric: tabular-nums;
		font-weight: 600;
	}
	.switch {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		min-height: 32px;
	}
	.foot {
		display: flex;
		flex-wrap: wrap;
		grid-column: 1 / -1;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		min-height: 28px;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
</style>
