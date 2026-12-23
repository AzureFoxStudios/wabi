<!-- A settings row with a slider: the words and the value on the left, the slider on the right. -->
<script lang="ts">
	interface Props {
		id: string;
		label: string;
		/** The value in words ("64%", "120 ms"); shown beside the label and read out. */
		text: string;
		hint?: string;
		value: number;
		min: number;
		max: number;
		step: number;
		disabled?: boolean;
		sub?: boolean;
		oninput: (value: number) => void;
		/** Once, when the slider is let go. */
		onchange?: (value: number) => void;
	}

	let { id, label, text, hint, value, min, max, step, disabled = false, sub = false, oninput, onchange }: Props = $props();
	const fill = $derived(`${Math.round(((Math.min(max, Math.max(min, value)) - min) / (max - min)) * 100)}%`);
</script>

<div class="w-srow" class:settings-srow--sub={sub} class:settings-srow--off={disabled}>
	<div class="w-srow__text">
		<div class="w-srow__label"><label for={id}>{label}</label><span class="value">{text}</span></div>
		{#if hint}<p class="w-srow__hint">{hint}</p>{/if}
	</div>
	<div class="w-srow__control">
		<input
			{id}
			class="w-range settings-range"
			type="range"
			{min}
			{max}
			{step}
			{value}
			{disabled}
			style:--w-range-fill={fill}
			aria-valuetext={text}
			oninput={(event) => oninput(Number(event.currentTarget.value))}
			onchange={(event) => onchange?.(Number(event.currentTarget.value))}
		/>
	</div>
</div>

<style>
	.w-srow {
		min-height: 52px;
		padding-block: 8px;
	}
	.value {
		color: var(--w-mute);
		font: var(--w-t-mono);
	}
</style>
