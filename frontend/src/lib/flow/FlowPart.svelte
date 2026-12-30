<!-- One part, opened: what it does, and its numbers to try. Nothing here changes the map in the message. -->
<script lang="ts">
	import { _ } from 'svelte-i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Switch from '$lib/components/ui/Switch.svelte';
	import { dialValues, valueOf } from './engine';
	import type { FlowRun } from './run.svelte';
	import { FLOW_LIMITS, type Num, type Part } from './types';

	let { run, part, onclose }: { run: FlowRun; part: Part; onclose: () => void } = $props();

	interface Field {
		key: string;
		label: string;
		value: number;
		step: number;
		most: number;
		unit?: string;
	}
	const { doc } = $derived(run);
	const uid = $props.id();

	const fields = $derived.by((): Field[] => {
		const dials = dialValues(doc, run.choices);
		const list: Field[] = [];
		const add = (id: string, field: string, label: string, num: Num | undefined, fallback: number, most: number, unit?: string) => {
			// A number that hangs on a dial is turned there.
			if (typeof num === 'string') return;
			const key = `${id}.${field}`;
			const value = run.choices.edits?.[key] ?? valueOf(num, dials, fallback);
			list.push({ key, label, value, step: value >= 40 ? 5 : 1, most, unit });
		};
		if (part.kind === 'source') {
			add(part.id, 'gives', $_('flow.field_gives'), part.gives, 1, FLOW_LIMITS.count);
			if (part.every) add(part.id, 'every', $_('flow.field_every'), Math.round(((part.every.from + part.every.to) / 2) * 10) / 10, 1, 10_000, part.every.unit === 'cycle' ? doc.cycle.name : $_(`flow.unit_${part.every.unit}`));
			if (part.odds !== undefined) add(part.id, 'odds', $_('flow.field_odds'), Math.round((part.odds as number) * 10) / 10, 100, 100, '%');
		} else if (part.kind === 'store' && !part.kinds) {
			add(part.id, 'start', $_('flow.field_start'), part.start, 0, FLOW_LIMITS.count);
			add(part.id, 'limit', $_('flow.field_limit'), part.limit, 0, FLOW_LIMITS.count);
		} else if (part.rule) {
			add(part.id, 'than', $_(part.rule.when === 'over' ? 'flow.field_over' : part.rule.when === 'under' ? 'flow.field_under' : 'flow.field_than'), part.rule.than, 0, FLOW_LIMITS.count);
			if (part.rule.then === 'slow') add(part.id, 'speed', $_('flow.field_speed'), typeof part.rule.speed === 'number' ? Math.round(part.rule.speed) : part.rule.speed, 100, 100, '%');
		}
		const name = (id: string) => doc.parts.find((one) => one.id === id)?.name ?? '';
		const sharing = part.kind === 'chance';
		for (const link of doc.links) {
			if (link.remark) continue;
			if (link.from === part.id && (sharing || part.kind === 'choice' || part.kind === 'step'))
				if (!sharing || link.share !== undefined) add(link.id, sharing ? 'share' : 'amount', $_('flow.field_to', { values: { name: name(link.to) } }), sharing ? link.share : link.amount, 1, sharing ? 100 : FLOW_LIMITS.count, sharing ? '%' : link.thing);
			if (link.to === part.id && part.kind === 'step' && doc.parts.find((one) => one.id === link.from)?.kind !== 'choice') add(link.id, 'amount', $_('flow.field_from', { values: { name: name(link.from) } }), link.amount, 1, FLOW_LIMITS.count, link.thing);
		}
		return list;
	});
	const ways = $derived(part.kind === 'choice' ? doc.links.filter((link) => link.from === part.id && !link.remark) : []);
	const picked = $derived(run.choices.picks?.[part.id] ?? '');
	const set = (field: Field, value: number) => run.edit(field.key, Number.isFinite(value) ? Math.min(field.most, Math.max(0, value)) : undefined);
</script>

<div class="part" role="group" aria-label={part.name}>
	<header>
		<div>
			<strong>{part.name}</strong>
			<span>{$_(`flow.kind_${part.kind}`)}{part.planned ? ` · ${$_('flow.key_planned')}` : ''}</span>
		</div>
		<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('flow.close')} onclick={onclose}><Icon name="x" size={16} /></button>
	</header>
	{#if part.rule}
		<div class="line">
			<span id="{uid}-on">{$_('flow.rule_works')}</span>
			<Switch labelledby="{uid}-on" checked={!(run.choices.off ?? []).includes(part.id)} onchange={(on) => run.switchRule(part.id, on)} />
		</div>
	{/if}
	{#each fields as field (field.key)}
		<div class="line">
			<label for="{uid}-{field.key}">{field.label}</label>
			<span class="stepper">
				<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('flow.less', { values: { name: field.label } })} onclick={() => set(field, field.value - field.step)}><Icon name="minus" size={16} /></button>
				<input id="{uid}-{field.key}" class="w-field" type="number" inputmode="decimal" min="0" max={field.most} value={field.value} onchange={(event) => set(field, event.currentTarget.valueAsNumber)} />
				<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('flow.more', { values: { name: field.label } })} onclick={() => set(field, field.value + field.step)}><Icon name="plus" size={16} /></button>
				{#if field.unit}<small>{field.unit}</small>{/if}
			</span>
		</div>
	{/each}
	{#if ways.length > 1}
		<div class="ways" role="radiogroup" aria-label={$_('flow.always_pick')}>
			{#each [{ id: '', name: $_('flow.in_turn') }, ...ways.map((link) => ({ id: link.id, name: doc.parts.find((one) => one.id === link.to)?.name ?? '' }))] as way (way.id)}
				<button type="button" role="radio" class="w-btn w-btn--sm" aria-checked={picked === way.id} onclick={() => run.choose({ picks: { ...run.choices.picks, [part.id]: way.id } })}>{way.name}</button>
			{/each}
		</div>
	{/if}
	{#if !fields.length && !part.rule && ways.length < 2}<div class="says">{$_('flow.nothing_to_turn')}</div>{/if}
</div>

<style>
	.part {
		display: grid;
		gap: 8px;
		margin-top: 12px;
		padding: 12px 14px;
		border: var(--w-bw) solid var(--w-line);
		border-radius: var(--radius-lg);
		background: var(--w-bg2);
	}
	.part header {
		display: flex;
		align-items: start;
		justify-content: space-between;
		gap: 12px;
	}
	.part header div {
		display: grid;
	}
	.part strong {
		color: var(--w-text);
		font: var(--w-t-label);
	}
	.part header span,
	.part .says {
		margin: 0;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.line {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 4px 12px;
		color: var(--w-text);
		font: var(--w-t-ui);
	}
	.stepper {
		display: inline-flex;
		align-items: center;
		gap: 4px;
	}
	.stepper input {
		width: 78px;
		text-align: center;
		appearance: textfield;
	}
	.stepper input::-webkit-inner-spin-button {
		display: none;
	}
	.part small {
		min-width: 34px;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.ways {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
	}
	.ways [aria-checked='true'] {
		border-color: var(--flow-1);
		background: var(--w-accent-soft);
	}
</style>
