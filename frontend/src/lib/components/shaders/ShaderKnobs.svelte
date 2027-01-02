<!-- What the maker of a shader left open, one row for each: a slider, a switch, a colour, a choice or a picture. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import ColorField from '../ui/ColorField.svelte';
	import Select from '../ui/Select.svelte';
	import Switch from '../ui/Switch.svelte';
	import { colorOf, hexOf, knobLabel, placesOf } from '$lib/shaders/knobWords';
	import type { Knob } from '$lib/shaders/plan';
	import { valueIn, type KnobValues } from '$lib/shaders/shaderFile';

	interface Props {
		knobs: Knob[];
		values: KnobValues;
		onturn: (name: string, value: number[]) => void;
		/** What stands in the place of a picture, and what else could. */
		picked: ReadonlyMap<string, string>;
		pictures: { value: string; label: string }[];
		onpick: (name: string, value: string) => void;
	}
	let { knobs, values, onturn, picked, pictures, onpick }: Props = $props();
	const id = $props.id();
	const AXES = ['x', 'y', 'z', 'w'];
	const fill = (value: number, min: number, max: number) => `--w-range-fill: ${Math.min(100, Math.max(0, ((value - min) / (max - min)) * 100))}%`;
	/** What is drawn here; the last two only where the file asks for them. */
	const own = (asked: string) => ['noise', 'sprite', 'white', 'black', ...(asked === 'flat' || asked === 'clear' ? [asked] : [])].map((value) => ({ value, label: $_(`shader.picture.${value}`) }));
</script>

<div class="knobs">
	{#each knobs as knob (knob.name)}
		{@const label = knobLabel(knob)}
		{@const now = knob.kind === 'picture' ? [] : (valueIn(values, knob.name) ?? knob.start)}
		{#if knob.kind === 'number'}
			{#each now as value, at (at)}
				{@const name = now.length > 1 ? `${label} ${AXES[at]}` : label}
				<label class="knob" title={knob.name}>
					<span class="knob__name">{name}</span>
					<output class="knob__value">{value.toFixed(placesOf(knob.step))}</output>
					<input type="range" class="w-range" min={knob.min} max={knob.max} step={knob.step} {value} style={fill(value, knob.min, knob.max)} aria-label={name}
						oninput={(event) => onturn(knob.name, now.map((old, n) => (n === at ? event.currentTarget.valueAsNumber : old)))} />
				</label>
			{/each}
		{:else if knob.kind === 'switch'}
			<div class="knob knob--line" title={knob.name}>
				<span class="knob__name" id="{id}-{knob.name}">{label}</span>
				<Switch controlled checked={now[0] !== 0} labelledby="{id}-{knob.name}" onchange={(on) => onturn(knob.name, [on ? 1 : 0])} />
			</div>
		{:else if knob.kind === 'color'}
			<div class="knob knob--line" title={knob.name}>
				<span class="knob__name">{label}</span>
				<ColorField {label} value={hexOf(now)} oninput={(hex) => onturn(knob.name, colorOf(hex, now))} />
			</div>
		{:else if knob.kind === 'choice'}
			<div class="knob knob--line" title={knob.name}>
				<span class="knob__name">{label}</span>
				<Select ariaLabel={label} options={knob.options.map((one) => ({ value: String(one.value), label: one.label }))} value={String(now[0])} onchange={(value: string) => onturn(knob.name, [Number(value)])} />
			</div>
		{:else}
			<div class="knob knob--line" title={knob.name}>
				<span class="knob__name">{label}</span>
				<Select ariaLabel={label} options={[...pictures, ...own(knob.own)]} value={picked.get(knob.name) ?? knob.own} onchange={(value: string) => onpick(knob.name, value)} />
			</div>
		{/if}
	{/each}
</div>

<style>
	.knobs { display: grid; gap: 10px; min-width: 0; }
	.knob { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; column-gap: 12px; min-width: 0; }
	.knob--line { min-height: 32px; }
	.knob__name { overflow: hidden; font: var(--w-t-small); text-overflow: ellipsis; white-space: nowrap; }
	.knob__value { color: var(--w-mute); font: var(--w-t-mono); font-variant-numeric: tabular-nums; }
	.knob .w-range { grid-column: 1 / -1; width: 100%; }
	/* A finger needs more room than a mouse. */
	@media (pointer: coarse) {
		.knob :global(.color-field) { height: 44px; }
		.knob :global(.color-field__swatch) { width: 36px; height: 36px; }
	}
</style>
