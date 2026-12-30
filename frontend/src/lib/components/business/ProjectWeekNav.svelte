<script lang="ts">
	import { _, dateLocale } from '$lib/i18n';
	import { weekOf } from '$lib/business/projectCalendar';
	import Icon from '../ui/Icon.svelte';

	let { week = $bindable() }: { week: Date } = $props();
	const days = $derived(weekOf(week));
	const short = $derived(new Intl.DateTimeFormat($dateLocale, { month: 'short', day: 'numeric' }));
	const full = $derived(new Intl.DateTimeFormat($dateLocale, { dateStyle: 'medium' }));
	/** The year only where it is not plain: a week that has no day in this year. */
	const plain = $derived(days.some(day => day.getFullYear() === new Date().getFullYear()));

	function step(delta: number) {
		week = new Date(week.getFullYear(), week.getMonth(), week.getDate() + delta * 7);
	}
</script>

<div class="week">
	<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('project_calendar.prev_week')} onclick={() => step(-1)}><Icon name="chevLeft" /></button>
	<b aria-live="polite" title="{full.format(days[0])} – {full.format(days[6])}">{short.format(days[0])} – {(plain ? short : full).format(days[6])}</b>
	<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('project_calendar.next_week')} onclick={() => step(1)}><Icon name="chevRight" /></button>
	<button type="button" class="w-btn w-btn--sm" onclick={() => week = new Date()}>{$_('messages.day_today')}</button>
</div>

<style>
	.week { display: flex; flex: none; align-items: center; gap: 2px; margin-inline-start: auto; color: var(--w-text); font: var(--w-t-small); white-space: nowrap; }
	.week .w-btn { margin-inline-start: 4px; padding-inline: 8px; }
</style>
