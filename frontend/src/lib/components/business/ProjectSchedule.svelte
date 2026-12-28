<script lang="ts">
	import { _ } from '$lib/i18n';
	/**
	 * The list on the project's Calendar: its cards by day, those without a date at the end, readable at
	 * a glance and copied as plain text. ProjectCalendar reads the cards; there is no second copy of the data.
	 * Cards carry a due date, not a time of day, so times belong in the card title or in a wiki schedule table.
	 */
	import { copyToClipboard } from '$lib/shareToChannel';
	import { dayKey, dueDay, startOfDay } from '$lib/business/plannerCalendar';
	import { cardsByDay } from '$lib/business/projectCalendar';
	import type { ProjectCard } from '$lib/business/sharedCards';
	import Icon from '$lib/components/ui/Icon.svelte';
	import EmptyState from '$lib/components/ui/EmptyState.svelte';

	let { cards, now, who, onOpen }: {
		cards: ProjectCard[];
		now: number;
		who: (id: number | null) => string;
		onOpen: (card: ProjectCard) => void;
	} = $props();
	let notice = $state('');

	const STATUS: Record<string, string> = { ideas: $_('project_schedule.idea'), todo: $_('project_schedule.to_do'), in_progress: $_('project_schedule.in_progress'), done: $_('project_schedule.done'), scrapped: $_('project_schedule.set_aside') };
	const locale = document.documentElement.lang || undefined;

	const groups = $derived.by(() => {
		const today = startOfDay(now);
		const out = [...cardsByDay(cards).entries()]
			.map(([key, rows]) => ({ key, rows, day: dueDay(rows[0].dueDateMillis!) }))
			.sort((a, b) => a.day.getTime() - b.day.getTime())
			.map(({ key, rows, day }) => ({
				key, rows, overdue: day < today && rows.some((row) => row.status !== 'done'), today: key === dayKey(today),
				label: day.toLocaleDateString(locale, { weekday: 'short', month: 'short', day: 'numeric', ...(day.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }) })
			}));
		const undated = cards.filter((item) => item.dueDateMillis == null);
		return undated.length ? [...out, { key: 'none', rows: undated, overdue: false, today: false, label: $_('project_schedule.no_date') }] : out;
	});

	async function copyText(): Promise<void> {
		const text = groups.map((group) => `${group.label}\n${group.rows.map((row) => `  - ${row.title}${row.assigneeUserId != null ? ` (${who(row.assigneeUserId)})` : ''} [${STATUS[row.status] ?? row.status}]`).join('\n')}`).join('\n\n');
		try { await copyToClipboard(text); notice = $_('project_schedule.copied'); } catch { notice = $_('project_schedule.copy_failed'); }
		setTimeout(() => { notice = ''; }, 3000);
	}
</script>

{#if !groups.length}<EmptyState icon="calendarCheck" as="h3" title={$_('project_schedule.empty_title')} text={$_('project_schedule.empty')} />
{:else}
	<div class="schedule">
		<div class="tools">
			<p>{$_('project_schedule.hint')}</p>
			{#if notice}<span class="notice" role="status">{notice}</span>{/if}
			<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={copyText}><Icon name="copy" size={16} />{$_('project_schedule.copy_as_text')}</button>
		</div>
		<div class="table-scroll"><table aria-label={$_('project_schedule.aria_label')}>
			<thead><tr><th>{$_('project_schedule.th_day')}</th><th>{$_('project_schedule.th_what')}</th><th>{$_('project_schedule.th_who')}</th><th>{$_('project_schedule.th_status')}</th></tr></thead>
			<tbody>
				{#each groups as group (group.key)}
					{#each group.rows as row, index (row.taskId)}
						<tr class:done={row.status === 'done'} class:overdue={group.overdue && row.status !== 'done'}>
							<td class="day">{#if index === 0}<span class:today={group.today}>{group.label}</span>{#if group.today}<em>{$_('project_schedule.today')}</em>{:else if group.overdue}<em class="late">{$_('project_schedule.overdue')}</em>{/if}{/if}</td>
							<td class="what"><button type="button" onclick={() => onOpen(row)}>{row.title}</button></td>
							<td class="who">{who(row.assigneeUserId)}</td>
							<td class="state">{STATUS[row.status] ?? row.status}</td>
						</tr>
					{/each}
				{/each}
			</tbody>
		</table></div>
	</div>
{/if}

<style>
	.schedule { min-width: 0; color: var(--w-text); }
	.tools { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; min-height: 40px; }
	.tools p { margin: 0 auto 0 0; color: var(--w-mute); font: var(--w-t-small); }
	.notice { color: var(--w-mute); font: var(--w-t-small); }
	.table-scroll { overflow-x: auto; }
	table { width: 100%; border-collapse: collapse; }
	th { padding: 0 16px 8px 0; border-bottom: var(--w-bw) solid var(--w-line-strong); color: var(--w-faint); font: var(--w-t-kicker); letter-spacing: 0.12em; text-align: start; text-transform: uppercase; }
	td { padding: 10px 16px 10px 0; border-bottom: var(--w-bw) solid var(--w-line); font: var(--w-t-ui); vertical-align: baseline; }
	.day { width: 1%; min-width: 7rem; color: var(--w-mute); font: var(--w-t-mono); font-variant-numeric: tabular-nums; white-space: nowrap; }
	.day em { display: block; margin-top: 2px; color: var(--w-faint); font: var(--w-t-micro); }
	.day em.late { color: var(--w-danger); }
	.day .today { color: var(--w-text); }
	.what { overflow-wrap: anywhere; }
	.what button { margin: -6px; padding: 6px; border: 0; border-radius: var(--radius-sm); background: none; color: inherit; font: inherit; text-align: start; text-decoration: inherit; cursor: pointer; }
	.what button:hover { background: var(--w-raise); }
	.what button:focus-visible { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	.who, .state { width: 1%; color: var(--w-mute); font: var(--w-t-small); white-space: nowrap; }
	tr.done .what { color: var(--w-mute); text-decoration: line-through; text-decoration-color: var(--w-line-strong); }
	tr.overdue .what { color: var(--w-text); }
	/* A day's own cards share its rule: only the last row of the day draws one across the date. */
	tr:has(+ tr .day:empty) .day { border-bottom-color: transparent; }
	/* A phone has room for the day, the card and who has it; the status is on the opened card. */
	@media (max-width: 480px) { th:nth-child(4), .state { display: none; } .day { min-width: 5rem; } td, th { padding-inline-end: 10px; } }
	@media (pointer: coarse) { .what button { min-height: 44px; } }
</style>
