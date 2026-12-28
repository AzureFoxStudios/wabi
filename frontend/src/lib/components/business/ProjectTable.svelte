<script lang="ts">
	import { _ } from '$lib/i18n';
	import { tick } from 'svelte';
	import type { ProjectCard } from '$lib/business/sharedCards';
	import type { Lens } from '$lib/business/projectColors';
	import { ink, groupKey, throughLens } from '$lib/business/projectColors';
	import { dayKey, dueDay } from '$lib/business/plannerCalendar';
	import { weekOf, isLate } from '$lib/business/projectCalendar';
	import { projectColumns } from '$lib/business/projectColumns';
	import BaseModal from '../BaseModal.svelte';
	import Icon from '../ui/Icon.svelte';

	let { cards, all, lens, timeline, who, open, claim, canClaim, saving }: {
		cards: ProjectCard[]; all: ProjectCard[]; lens: Lens; timeline: boolean;
		who: (id: number) => string; open: (id: string) => void;
		claim: (card: ProjectCard) => void; canClaim: (card: ProjectCard) => boolean; saving: boolean;
	} = $props();

	let query = $state('');
	let picked = $state('');
	let sheet = $state(false);
	let width = $state(0);
	let week = $state(new Date());
	let list = $state<HTMLDivElement>();
	const narrow = $derived(width < 860);
	const days = $derived(weekOf(week));
	const today = dayKey(new Date());
	const date = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
	const full = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
	const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
	const columns = projectColumns();
	const owner = (card: ProjectCard) => card.assigneeUserId == null ? $_('kan.opt_unassigned') : who(card.assigneeUserId);
	const status = (card: ProjectCard) => columns.find(c => c.id === card.status)?.label ?? card.status;
	const rows = $derived.by(() => {
		const term = query.trim().toLowerCase();
		return throughLens(cards, lens).filter(card => !term ||
			[card.taskId, card.title, card.description, owner(card)].some(text => text?.toLowerCase().includes(term)));
	});
	const chosen = $derived(rows.find(card => card.taskId === picked));
	const current = $derived(chosen ?? rows[0]);
	$effect(() => {
		if (!narrow || !chosen) sheet = false;
	});

	function step(delta: number) {
		week = new Date(week.getFullYear(), week.getMonth(), week.getDate() + delta * 7);
	}
	function select(card: ProjectCard) {
		picked = card.taskId;
		sheet = narrow;
	}
	function move(event: KeyboardEvent, index: number) {
		const target = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: rows.length - 1 }[event.key];
		if (target === undefined) return;
		event.preventDefault();
		if (!rows[target]) return;
		picked = rows[target].taskId;
		list?.querySelectorAll<HTMLButtonElement>('.pick')[target]?.focus();
	}
	async function edit(id: string) {
		sheet = false;
		await tick();
		open(id);
	}
</script>

{#snippet count(card: ProjectCard)}
	{#if card.checklist.length}
		{@const done = card.checklist.filter(item => item.done).length}
		<span class="count"><progress max={card.checklist.length} value={done} aria-label={$_('office.editor.block_checklist')}></progress>{done}/{card.checklist.length}</span>
	{:else}—{/if}
{/snippet}

{#snippet details(card: ProjectCard)}
	<div class="inspect">
		<h3>{card.title}</h3>
		<div class="actions">
			<button type="button" class="w-btn w-btn--primary" onclick={() => edit(card.taskId)}>{$_('pflow.open_card')}</button>
			{#if canClaim(card)}
				<button type="button" class="w-btn" disabled={saving} onclick={() => claim(card)}>{$_(card.assigneeUserId ? 'spb.start_working' : 'spb.claim_task')}</button>
			{/if}
		</div>
		{#if card.blockedReason}<p class="warn"><b>{$_('spb.card_blocked')}</b> · {card.blockedReason}</p>{/if}
		{#if card.decision}<p class="warn"><b>{$_('spb.card_decision')}</b> · {card.decision.question}</p>{/if}
		<dl>
			<dt>{$_('kanban_task.status')}</dt><dd>{status(card)}</dd>
			<dt>{$_('kanban_task.priority')}</dt><dd>{$_('kan.pri_' + card.priority)}</dd>
			<dt>{$_('kanban_task.assignee')}</dt><dd>{owner(card)}</dd>
			<dt>{$_('kanban_task.due_date')}</dt><dd class:late={isLate(card)}>{card.dueDateMillis == null ? $_('project_schedule.no_date') : full.format(dueDay(card.dueDateMillis))}</dd>
		</dl>
		{#if card.description}<p>{card.description}</p>{/if}
		{#if card.checklist.length}
			<h4>{$_('office.editor.block_checklist')} {@render count(card)}</h4>
			{#each card.checklist as item}
				<p class="step"><input type="checkbox" disabled checked={item.done} aria-label={item.title} />{item.title}</p>
			{/each}
		{/if}
		{#if card.notes}<h4>{$_('places.notes')}</h4><p>{card.notes}</p>{/if}
		{#if card.relatedTaskIds.length}
			<h4>{$_('spb.linked')}</h4>
			{#each card.relatedTaskIds as id}
				{@const link = all.find(item => item.taskId === id)}
				{#if link}<button type="button" class="link" onclick={() => edit(id)}>{link.title}</button>{:else}<span>{id}</span>{/if}
			{/each}
		{/if}
	</div>
{/snippet}

<div class="planner-table" bind:clientWidth={width}>
	<div class="tools">
		<label class="w-field w-field--chrome">
			<Icon name="search" size={16} />
			<input type="search" placeholder={$_('kan.filter_tasks')} aria-label={$_('kan.filter_tasks')} bind:value={query} />
			<span aria-live="polite">{rows.length}/{cards.length}</span>
		</label>
		{#if timeline}
			<div class="week">
				<button type="button" class="w-ibtn" aria-label={$_('project_calendar.prev_week')} onclick={() => step(-1)}><Icon name="chevLeft" /></button>
				<b aria-live="polite">{date.format(days[0])} – {full.format(days[6])}</b>
				<button type="button" class="w-ibtn" aria-label={$_('project_calendar.next_week')} onclick={() => step(1)}><Icon name="chevRight" /></button>
				<button type="button" class="w-btn w-btn--sm" onclick={() => week = new Date()}>{$_('messages.day_today')}</button>
			</div>
		{/if}
	</div>
	<div class="split">
		<div class="list" bind:this={list}>
			<table class:timeline aria-label={$_(timeline ? 'spb.timeline_view' : 'spb.table_view')}>
				<thead><tr>
					<th>{$_('kanban_task.title')}</th>
					{#if timeline}
						{#each days as day}<th class="day" class:today={dayKey(day) === today} aria-label={full.format(day)}><small>{weekday.format(day)}</small>{day.getDate()}</th>{/each}
					{:else}
						<th class="priority">{$_('kanban_task.priority')}</th><th class="person">{$_('kanban_task.assignee')}</th><th class="due">{$_('kanban_task.due_date')}</th>
						<th class="checks">{$_('office.editor.block_checklist')}</th><th class="state">{$_('kanban_task.status')}</th>
					{/if}
				</tr></thead>
				<tbody>
					{#each rows as card, index (card.taskId)}
						{@const due = card.dueDateMillis == null ? null : dueDay(card.dueDateMillis)}
						<tr class:selected={current === card && !narrow} style:--mark={ink(lens.mode, groupKey(card, lens.mode))}>
							<td>
								<button type="button" class="pick" aria-pressed={!narrow ? current === card : undefined}
									aria-haspopup={narrow ? 'dialog' : undefined} onclick={() => select(card)} onkeydown={(event) => move(event, index)}>
									<i></i><span>{card.title}</span>
									{#if card.blockedReason || card.decision}<b title={$_(card.blockedReason ? 'spb.card_blocked' : 'spb.card_decision')}>{card.blockedReason ? '!' : '?'}</b>{/if}
								</button>
								{#if timeline}<small class:late={isLate(card)}>{due ? full.format(due) : $_('project_schedule.no_date')}</small>{/if}
							</td>
							{#if timeline}
								{#each days as day}
									<td class="day" class:today={dayKey(day) === today}>
										{#if due && dayKey(due) === dayKey(day)}<i title={full.format(day)}></i>{/if}
									</td>
								{/each}
							{:else}
								<td class="priority" style:color={ink('priority',card.priority)}>{$_('kan.pri_' + card.priority)}</td>
								<td class="person" title={owner(card)}>{owner(card)}</td>
								<td class="due" class:late={isLate(card)} title={due ? full.format(due) : ''}>{due ? date.format(due) : '—'}</td>
								<td class="checks">{@render count(card)}</td>
								<td class="state"><span style:color={ink('status',card.status)}>{status(card)}</span></td>
							{/if}
						</tr>
					{/each}
				</tbody>
			</table>
			{#if !rows.length}<p class="empty">{query.trim() ? $_('expressions.no_matches', { values: { query } }) : $_('spb.no_rows')}</p>{/if}
		</div>
		{#if !narrow && current}
			<aside aria-label={current.title}>{@render details(current)}</aside>
		{:else if narrow && sheet && chosen}
			<BaseModal isOpen={true} onClose={() => sheet = false} size="sm" title={$_('spb.table_view')} panelClass="project-inspector">
				{@render details(chosen)}
			</BaseModal>
		{/if}
	</div>
</div>
<style>
	.planner-table { container: ledger / inline-size; min-width: 0; padding: 0 var(--w-gutter) 16px; color: var(--w-text); font: var(--w-t-ui); }
	.tools, .week, .actions, .count, h4, .step { display: flex; gap: 8px; align-items: center; }
	.tools, .actions, h4 { flex-wrap: wrap; }
	.tools { justify-content: space-between; padding: 8px 0 12px; }
	.tools label { width: min(100%, 310px); }
	.tools input { min-width: 0; }
	.tools span, .count { font: var(--w-t-mono); color: var(--w-mute); }
	.week { font: var(--w-t-small); gap: 4px; flex-wrap: wrap; }
	.split { display: grid; grid-template-columns: minmax(0,1fr) minmax(260px,26%); border-block: var(--w-bw) solid var(--w-line); }
	.list, aside { overflow: auto; min-width: 0; height: clamp(310px, 62dvh, 900px); scroll-padding-top: 54px; }
	aside { background: var(--w-bg2); border-left: var(--w-bw) solid var(--w-line); }
	.list { container: rows / inline-size; }
	table { width: 100%; border-spacing: 0; table-layout: fixed; text-align: start; }
	thead { position: sticky; top: 0; z-index: 1; background: var(--w-bg2); }
	th, td { text-align: start; padding: 9px 8px; border-bottom: var(--w-bw) solid var(--w-line); font: var(--w-t-small); color: var(--w-mute); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	th { font-weight: 600; white-space: normal; overflow-wrap: anywhere; }
	.priority { width: 70px; }
	.person { width: 16%; }
	.due { width: 84px; }
	.checks { width: 100px; }
	.state { width: 106px; }
	td.state { white-space: normal; overflow-wrap: anywhere; }
	tr { position: relative; }
	tbody tr:hover { background: var(--w-lift); }
	tr.selected { background: var(--w-accent-soft); }
	tr:focus-within { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	.pick { display: flex; align-items: center; gap: 9px; width: 100%; font: var(--w-t-label); color: var(--w-text); text-align: start; padding: 0; background: transparent; border: 0; cursor: pointer; }
	.pick::after { content: ''; position: absolute; inset: 0; }
	.pick span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.pick b, .warn { color: var(--w-warn); }
	i { flex: none; display: inline-block; background: var(--mark); width: 8px; height: 8px; border-radius: 50%; }
	.day { text-align: center; width: 7%; padding-inline: 0; border-inline-start: var(--w-bw) solid var(--w-line); }
	.day i { width: 11px; height: 11px; transform: rotate(45deg); border-radius: 2px; }
	.today { background: var(--w-accent-soft); color: var(--w-accent); }
	.timeline small { display: block; font: var(--w-t-micro); }
	td small { padding-inline-start: 17px; }
	.late { color: var(--w-danger); }
	progress { width: 44px; height: 6px; accent-color: var(--w-ok); }
	.inspect { padding: 18px; font: var(--w-t-ui); color: var(--w-text); overflow-wrap: anywhere; }
	h3, h4, p, dd { margin: 0; }
	h3 { font: var(--w-t-title); }
	.actions, p { margin-top: 12px; }
	dl { display: grid; grid-template-columns: auto minmax(0,1fr); gap: 9px; padding-block: 14px; border-block: var(--w-bw) solid var(--w-line); }
	dt, p { color: var(--w-mute); font: var(--w-t-small); }
	dd { text-align: end; }
	h4 { margin-top: 20px; font: var(--w-t-label); }
	p { white-space: pre-wrap; }
	.step { margin-top: 6px; }
	.link { display: block; border: 0; background: none; padding: 6px 0; color: var(--w-accent); cursor: pointer; text-align: start; font: inherit; }
	.empty { padding: 20px; }
	@container ledger (max-width: 859px) {
		.split { grid-template-columns: minmax(0,1fr); }
		.list { height: auto; max-height: 65dvh; }
	}
	@container rows (max-width: 799px) {
		.priority { display: none; }
	}
	@container rows (max-width: 660px) {
		.person { display: none; }
		td { height: 46px; padding: 6px; }
		.pick span { white-space: normal; overflow-wrap: anywhere; }
	}
	@container rows (max-width: 520px) {
		.checks, th.day small { display: none; }
		.state { width: 80px; }
		.due { width: 62px; }
	}
	:global(.w-dialog.project-inspector) { top: auto; margin-bottom: 0; width: min(480px, 100vw); border-radius: var(--radius-xl) var(--radius-xl) 0 0; max-height: 85dvh; padding-bottom: env(safe-area-inset-bottom, 0px); }
</style>
