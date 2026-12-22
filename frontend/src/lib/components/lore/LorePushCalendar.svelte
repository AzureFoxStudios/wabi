<script lang="ts">
	import { _ } from '$lib/i18n';
	import { revisionCalendar } from '$lib/lore/activityCalendar';
	let { revisions }: { revisions: readonly { timestamp: number }[] } = $props();
	let days = $derived(revisionCalendar(revisions));
	/** The newest days stand at the end; a narrow screen opens there. */
	let strip = $state<HTMLElement>();
	$effect(() => { if (days.length && strip) strip.scrollLeft = strip.scrollWidth; });
	let maxCount = $derived(Math.max(1, ...days.map(day => day.count)));
</script>

<section class="calendar" aria-label={$_('lcal.summary')}>
	<div class="days" bind:this={strip} aria-label={$_('lcal.aria')} role="img">
		{#each days as day (day.date)}<span style:--heat={day.count ? `${30 + 70 * day.count / maxCount}%` : '0%'} title={$_('lcal.day_title', { values: { date: day.date, count: day.count } })}></span>{/each}
	</div>
	<p><b>{$_('lcal.shown', { values: { count: days.reduce((total, day) => total + day.count, 0) } })}</b> {$_('lcal.note')}</p>
</section>

<style>
	.days { display: grid; grid-auto-flow: column; grid-template-rows: repeat(7, 10px); grid-auto-columns: minmax(6px, 10px); gap: 3px; padding-bottom: 6px; overflow-x: auto; }
	.days span { border-radius: 1px; background: color-mix(in srgb, var(--w-sig) var(--heat), var(--w-lift)); }
	p { margin: 6px 0 0; color: var(--w-mute); font: var(--w-t-small); }
	b { color: var(--w-text); font: var(--w-t-label-sm); }
</style>
