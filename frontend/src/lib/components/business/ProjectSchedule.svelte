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
	import { thing } from '$lib/context-menu/thing';
	import { cardThing } from '$lib/business/plannerThings';
	import EmptyState from '$lib/components/ui/EmptyState.svelte';

	let { cards, now, who, onOpen }: {
		cards: ProjectCard[];
		now: number;
		who: (id: number | null) => string;
		onOpen: (card: ProjectCard) => void;
	} = $props();
	import ProjectColors from './ProjectColors.svelte';
	import { defaultLens, throughLens, groupKey, ink } from '$lib/business/projectColors';
	let lens = $state(defaultLens());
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
		const days = undated.length ? [...out, { key: 'none', rows: undated, overdue: false, today: false, label: $_('project_schedule.no_date') }] : out;
		return days.map(group => ({ ...group, rows: throughLens(group.rows, lens) })).filter(group => group.rows.length);
	});

	async function copyText(): Promise<void> {
		const text = groups.map((group) => `${group.label}\n${group.rows.map((row) => `  - ${row.title}${row.assigneeUserId != null ? ` (${who(row.assigneeUserId)})` : ''} [${STATUS[row.status] ?? row.status}]`).join('\n')}`).join('\n\n');
		try { await copyToClipboard(text); notice = $_('project_schedule.copied'); } catch { notice = $_('project_schedule.copy_failed'); }
		setTimeout(() => { notice = ''; }, 3000);
	}
</script>

{#if !cards.length}<EmptyState icon="calendarCheck" as="h3" title={$_('project_schedule.empty_title')} text={$_('project_schedule.empty')} />
{:else}
	<div class="schedule">
		<div class="tools">
			<p>{$_('project_schedule.hint')}</p>
			{#if notice}<span class="notice" role="status">{notice}</span>{/if}
			<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={copyText} disabled={!groups.length}><Icon name="copy" size={16} />{$_('project_schedule.copy_as_text')}</button>
		</div>
		<ProjectColors items={cards} bind:lens {who} />
		{#each groups as group (group.key)}
			<section class="day">
				<h3>
					{#if group.today}<strong>{$_('project_schedule.today')}</strong>
					{:else if group.overdue && group.rows.some(row => row.status !== 'done')}<strong class="late">{$_('project_schedule.overdue')}</strong>{/if}
					{group.label}
				</h3>
				<div>
					{#each group.rows as row (row.taskId)}
						<button type="button" class="entry" use:thing={cardThing(row, { open: () => onOpen(row) })} aria-label={row.title} class:done={row.status === 'done'} onclick={() => onOpen(row)}>
							<i style:background={ink(lens.mode, groupKey(row, lens.mode))}></i>
							<span class="title">{row.title}</span>
							<span>{who(row.assigneeUserId) || $_('kan.opt_unassigned')}</span>
							<span class:urgent={row.priority === 'urgent'}>{$_(`kan.pri_${row.priority}`)}</span>
							<span>{STATUS[row.status] ?? row.status}</span>
							<Icon name="arrowRight" size={14} />
						</button>
					{/each}
				</div>
			</section>
		{:else}<p role="status">{$_('pflow.no_group')}</p>{/each}
	</div>
{/if}

<style>
	.schedule { min-width: 0; color: var(--w-text); }
	.tools { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; min-height: 40px; }
	.tools p { margin: 0 auto 0 0; color: var(--w-mute); font: var(--w-t-small); }
	.notice { color: var(--w-mute); font: var(--w-t-small); }
	.schedule { container: agenda / inline-size; }
	h3 { margin: 0; font: var(--w-t-heading); }

	h3 { padding: 14px 0 6px; }
	h3 strong { display: block; color: var(--w-accent); font: var(--w-t-kicker); text-transform: uppercase; letter-spacing: .08em; }
	.day { display: grid; grid-template-columns: minmax(0, 1fr); border-bottom: var(--w-bw) solid var(--w-line-strong); }
	.entry { display: grid; align-items: center; width: 100%; text-align: start; min-height: 50px; padding: 10px 6px; gap: 4px 10px; grid-template-columns: 8px minmax(0, 1fr) auto auto 14px; border: 0; border-radius: 0; background: none; font: var(--w-t-small); color: var(--w-mute); overflow-wrap: anywhere; cursor: pointer; }
	.entry + .entry { border-top: var(--w-bw) solid var(--w-line); }
	.entry:hover { background: var(--w-raise); }
	.entry:focus-visible { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	.entry i { width: 7px; height: 7px; border-radius: 50%; grid-row: 1; }
	.title { color: var(--w-text); font: var(--w-t-label); }
	.done .title { color: var(--w-mute); }
	.urgent, .late { color: var(--w-danger); }
	@container agenda (min-width: 50rem) {
		.day { grid-template-columns: minmax(9rem, 19%) minmax(0,1fr); gap: 14px; }
		.entry { grid-template-columns: 8px minmax(0,2fr) minmax(0,1fr) minmax(0,.65fr) minmax(0,.8fr) 14px; }
	}
	@container agenda (max-width: 49.999rem) {
		.title { grid-column: 2 / 5; }
		.entry :global(svg) { grid-column: 5; grid-row: 1; }
		.entry span:nth-child(3) { grid-column: 2; }

	}
</style>
