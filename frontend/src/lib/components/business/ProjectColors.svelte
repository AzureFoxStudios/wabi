<script lang="ts">
	import { _ } from '$lib/i18n';
	import { groupKey, ink, compareKeys, type ColorCard, type ColorMode, type Lens } from '$lib/business/projectColors';
	import Select from '$lib/components/ui/Select.svelte';

	let { items, lens = $bindable(), who }: {
		items: ColorCard[]; lens: Lens; who: (id: number) => string;
	} = $props();
	const modes = $derived([
		{ value: 'status', label: $_('kanban_task.status') },
		{ value: 'priority', label: $_('kanban_task.priority') },
		{ value: 'assignee', label: $_('kanban_task.assignee') }
	]);
	const groups = $derived.by(() => {
		const counts = new Map<string, number>();
		for (const card of items) {
			const key = groupKey(card, lens.mode);
			counts.set(key, (counts.get(key) ?? 0) + 1);
		}
		return [...counts.keys()].sort(compareKeys).map(key => ({ key, count: counts.get(key) }));
	});
	function label(mode: ColorMode, key: string) {
		if (key === 'scrapped') return $_('project_schedule.set_aside');
		if (mode === 'assignee') return key === 'none' ? $_('kan.opt_unassigned') : who(Number(key));
		if (mode === 'priority') return $_(`kan.pri_${key}`);
		return $_(`project_map.${key === 'todo' ? 'to_do' : key}`);
	}
</script>

<div class="colors">
	<Select label={$_('pflow.color_by')} heading={$_('pflow.color_by')} options={modes} value={lens.mode}
		onchange={(mode) => lens = { ...lens, mode: mode as ColorMode, filter: '' }} />
	<div class="legend" role="group" aria-label={$_('pflow.show')}>
		<button type="button" aria-pressed={!lens.filter} onclick={() => lens.filter = ''}>{$_('gallery.filter_all')} <small>{items.length}</small></button>
		{#each groups as group (group.key)}
			<button type="button" aria-pressed={lens.filter === group.key}
				onclick={() => lens.filter = lens.filter === group.key ? '' : group.key}>
				<i style:background={ink(lens.mode, group.key)}></i>
				{label(lens.mode, group.key)} <small>{group.count}</small>
			</button>
		{/each}
	</div>
	<button class="w-btn w-btn--sm w-btn--quiet" type="button" aria-pressed={lens.grouped} onclick={() => lens.grouped = !lens.grouped}>
		{$_('pflow.group_color')}
	</button>
</div>

<style>
	.colors, .legend, .legend button { display: flex; align-items: center; gap: 6px; min-width: 0; }
	.colors { flex-wrap: wrap; padding-block: 6px; border-block: var(--w-bw) solid var(--w-line); }
	.legend { flex: 1 1 20rem; overflow: auto; gap: 2px; }
	.legend button { flex: none; background: none; border: 0; padding: 8px; border-radius: var(--radius-sm); color: var(--w-mute); font: var(--w-t-small); cursor: pointer; white-space: nowrap; }
	.legend button:is(:hover,[aria-pressed='true']) { background: var(--w-raise); color: var(--w-text); }
	.legend button[aria-pressed='true'] { text-decoration: underline; text-underline-offset: 4px; text-decoration-color: var(--w-sig); }
	.legend button:focus-visible { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	i { width: 7px; height: 7px; border-radius: 50%; }
	small { font: var(--w-t-micro); color: var(--w-mute); }
	@media (max-width: 600px), (pointer: coarse) {
		.legend { order: 2; flex-basis: 100%; }
		button { min-height: 44px; }
	}
</style>
