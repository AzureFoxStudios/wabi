<script lang="ts">
	/** Asked where guest access is closed: sign guests out now, or give them notice first. */
	import { _ as t } from '$lib/i18n';
	import Segmented from '../ui/Segmented.svelte';
	import Select from '../ui/Select.svelte';
	import { GRACE_CHOICES, type GraceMinutes, type GuestDeparture } from './guestDeparture';

	let { value = $bindable(), disabled = false, id }: { value: GuestDeparture; disabled?: boolean; id: string } = $props();
	let minutes = $state<GraceMinutes>(15);

	function choose(mode: string, grace: GraceMinutes = minutes): void {
		minutes = grace;
		value = mode === 'notice' ? { mode: 'notice', graceMinutes: grace } : { mode: 'sign_out_now' };
	}
</script>

<div class="departure">
	<p class="departure__label" id="{id}-label">{$t('ast.departure_label')}</p>
	<div class="departure__controls">
		<Segmented
			labelledby="{id}-label"
			options={[
				{ value: 'sign_out_now', label: $t('ast.departure_now') },
				{ value: 'notice', label: $t('ast.departure_notice') }
			]}
			value={value.mode}
			{disabled}
			onchange={(mode) => choose(mode)}
		/>
		{#if value.mode === 'notice'}
			<Select
				ariaLabel={$t('ast.departure_minutes_label')}
				options={GRACE_CHOICES.map((grace) => ({ value: String(grace), label: $t('ast.departure_minutes', { values: { minutes: grace } }) }))}
				value={String(value.graceMinutes)}
				{disabled}
				onchange={(grace) => choose('notice', Number(grace) as GraceMinutes)}
			/>
		{/if}
	</div>
</div>

<style>
	.departure {
		display: grid;
		gap: 8px;
		min-width: 0;
	}
	.departure__label {
		margin: 0;
		color: var(--w-text);
		font: var(--w-t-small);
	}
	.departure__controls {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
	}
</style>
