<script lang="ts">
	import { _ } from '$lib/i18n';
	import { groupKey, ink, compareKeys, type ColorCard, type ColorMode, type Lens } from '$lib/business/projectColors';
	import type { Snippet } from 'svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Select from '$lib/components/ui/Select.svelte';
	import Tooltip from '$lib/components/ui/Tooltip.svelte';

	let { items, lens = $bindable(), who, bar = false, children }: {
		items: ColorCard[]; lens: Lens; who: (id: number) => string;
		/** One tight row of the Board's toolbar; `children` stand at its end. */
		bar?: boolean; children?: Snippet;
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

{#snippet group()}
	<button class="w-btn w-btn--sm w-btn--quiet group" type="button" aria-pressed={lens.grouped} onclick={() => lens.grouped = !lens.grouped}>
		{#if bar}<Icon name="layers" size={16} />{/if}<span>{$_('pflow.group_color')}</span>
	</button>
{/snippet}

<div class="colors" class:bar>
	<Select label={$_('pflow.color_by')} heading={$_('pflow.color_by')} options={modes} value={lens.mode}
		onchange={(mode) => lens = { ...lens, mode: mode as ColorMode, filter: '' }} />
	{#if bar}<Tooltip text={$_('pflow.group_color')} placement="bottom">{@render group()}</Tooltip>{/if}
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
	{#if !bar}{@render group()}{/if}
	{@render children?.()}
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
	/* In the toolbar the groups stand right after what makes them, and wrap instead of running off the side. */
	.bar { flex-wrap: nowrap; gap: 4px; padding-block: 0 8px; border: 0; }
	.bar .legend { order: 0; flex: 1 1 0; flex-wrap: wrap; overflow: visible; gap: 0; margin-inline-start: 4px; }
	.bar .legend button { padding: 6px 5px; gap: 5px; }
	.bar .group { height: 32px; }
	.bar .group[aria-pressed='true'] { background: var(--w-raise); color: var(--w-text); }
	@container stage (max-width: 1079.98px) {
		.bar :global(.w-select__label) { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
	}
	@container stage (min-width: 600px) and (max-width: 1079.98px) {
		.bar .group { width: 28px; padding: 0; }
		.bar .group span { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
	}
	@container stage (max-width: 599.98px) {
		.bar { flex-wrap: wrap; gap: 0 2px; }
		.bar .legend { display: contents; }
		/* A finger gets no tooltip, so here the word stays and the icon goes. */
		.bar .group :global(svg) { display: none; }
	}
	@media (pointer: coarse) {
		.bar .group { min-width: 44px; height: 44px; }
	}
</style>
