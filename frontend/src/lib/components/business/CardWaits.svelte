<!--
	Which cards have to be finished before this one can start. Used inside the card dialog, which
	keeps the draft and saves it; the server refuses a circle.
-->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import type { ProjectCard } from '$lib/business/sharedCards';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Select from '$lib/components/ui/Select.svelte';

	let { taskId = null, cards, waits = $bindable(), stateName }: {
		taskId?: string | null; cards: ProjectCard[]; waits: string[]; stateName: (status: string) => string;
	} = $props();

	const closed = (card: ProjectCard) => card.isArchived || ['done', 'scrapped', 'archived'].includes(card.status);
	const find = (id: string) => cards.find((card) => card.taskId === id);
	/** Cards that already wait for this one, near or far: choosing one would close a circle. */
	const after = $derived.by(() => {
		const found = new Set<string>(taskId ? [taskId] : []);
		for (let grew = true; grew; ) {
			grew = false;
			for (const card of cards) if (!found.has(card.taskId) && card.waitsOnTaskIds?.some((id) => found.has(id))) { found.add(card.taskId); grew = true; }
		}
		return found;
	});
	const options = $derived(cards
		.filter((card) => !closed(card) && !after.has(card.taskId) && !waits.includes(card.taskId))
		.map((card) => ({ value: card.taskId, label: `${card.title} (${stateName(card.status)})` })));
	const next = $derived(cards.filter((card) => taskId && !closed(card) && card.waitsOnTaskIds?.includes(taskId)));
</script>

<section class="waits" aria-labelledby="card-waits">
	<header><h3 class="w-label" id="card-waits">{$_('pflow.waits_on')}</h3><p>{$_('pflow.waits_help')}</p></header>
	{#if waits.length}
		<ul>
			{#each waits as id (id)}
				{@const card = find(id)}
				<li>
					<span class="w-dot {!card || closed(card) ? 'w-dot--ok' : 'w-dot--warn'}" aria-hidden="true"></span>
					<span class="title">{card?.title ?? $_('spb.unavailable_card')}</span>
					<small>{card ? stateName(card.status) : ''}</small>
					<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('pflow.waits_remove', { values: { name: card?.title ?? id } })} onclick={() => (waits = waits.filter((other) => other !== id))}><Icon name="x" size={14} /></button>
				</li>
			{/each}
		</ul>
	{/if}
	{#if options.length}
		<Select class="card-select" ariaLabel={$_('pflow.waits_add')} heading={$_('pflow.waits_add')} placeholder={$_('pflow.waits_add')} {options} value="" controlled onchange={(id) => { if (id) waits = [...waits, id]; }} />
	{/if}
	{#if next.length}<p class="next">{$_('pflow.waited_for_by', { values: { names: next.map((card) => card.title).join(', ') } })}</p>{/if}
</section>

<style>
	.waits { display: flex; flex-direction: column; gap: 10px; padding-top: 16px; border-top: var(--w-bw) solid var(--w-line); }
	h3 { margin: 0; }
	header p, .next { margin: 0; color: var(--w-mute); font: var(--w-t-small); overflow-wrap: anywhere; }
	ul { margin: 0; padding: 0; list-style: none; }
	li { display: flex; align-items: center; gap: 10px; min-height: 34px; border-bottom: var(--w-bw) solid var(--w-line); font: var(--w-t-ui); }
	.title { flex: 1; min-width: 0; overflow-wrap: anywhere; }
	small { flex: none; color: var(--w-faint); font: var(--w-t-micro); }
</style>
