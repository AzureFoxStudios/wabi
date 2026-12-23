<script lang="ts">
	import { _ } from '$lib/i18n';
	import EmptyState from '$lib/components/ui/EmptyState.svelte';
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
	import { projects, sprints, todos } from '$lib/business/store';
	import type { Project, Sprint, Todo } from '$lib/business/types';
	import PlannerAvatar from './PlannerAvatar.svelte';
	import {
		plannerUserById,
		getPlannerUserName,
		getPlannerUserColor,
		getPlannerUserAvatarUrl,
		parseAssigneeId
	} from '$lib/business/plannerUsers';

	let {
		selectedProjectId = null,
		/** Off where the page already titles the chart. */
		showHeader = true
	}: { selectedProjectId?: string | null; showHeader?: boolean } = $props();

	const DAY_MS = 24 * 60 * 60 * 1000;
	const MAX_MARKS = 40;

	interface Row {
		project: Project;
		start: number;
		end: number;
		sprints: Sprint[];
		due: Todo[];
		total: number;
		percent: number;
	}

	// One pass over the tasks per change, shared by every row.
	const rows = $derived.by<Row[]>(() => {
		const byProject = new Map<string, Todo[]>();
		for (const todo of $todos) {
			if (!todo.projectId) continue;
			const list = byProject.get(todo.projectId);
			if (list) list.push(todo);
			else byProject.set(todo.projectId, [todo]);
		}
		return $projects
			.filter((project) => (selectedProjectId ? project.id === selectedProjectId : !project.parentId))
			.map((project) => {
				const tasks = byProject.get(project.id) ?? [];
				const done = tasks.filter((task) => task.status === 'done').length;
				return {
					project,
					start: project.startDate || project.createdAt,
					end: project.targetEndDate || Date.now(),
					sprints: $sprints.filter((sprint) => sprint.projectId === project.id),
					due: tasks.filter((task) => task.dueDate && task.status !== 'archived').sort((a, b) => (a.dueDate || 0) - (b.dueDate || 0)),
					total: tasks.length,
					percent: tasks.length ? Math.round((done / tasks.length) * 100) : 0
				};
			});
	});

	const span = $derived.by(() => {
		const dates = rows.flatMap((row) => [row.start, row.end, ...row.sprints.flatMap((s) => [s.startDate, s.endDate]), ...row.due.map((t) => t.dueDate as number)]);
		const from = new Date(dates.length ? Math.min(...dates) : Date.now());
		const to = new Date(dates.length ? Math.max(...dates) : Date.now());
		const min = new Date(from.getFullYear(), from.getMonth(), 1).getTime();
		const max = new Date(to.getFullYear(), to.getMonth() + 1, 1).getTime();
		const months: number[] = [];
		for (const cursor = new Date(min); cursor.getTime() < max; cursor.setMonth(cursor.getMonth() + 1)) months.push(cursor.getTime());
		return { min, max, months };
	});

	const at = (time: number): number => Math.min(100, Math.max(0, ((time - span.min) / (span.max - span.min)) * 100));
	const place = (start: number, end: number): string => {
		const left = at(start);
		return `left:${left}%;width:${Math.min(100 - left, Math.max(1.2, at(Math.max(end, start + DAY_MS)) - left))}%`;
	};
	const day = (time: number): string => new Date(time).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
	const month = (time: number): string => {
		const date = new Date(time);
		return date.toLocaleDateString(undefined, { month: 'short', year: date.getMonth() === 0 ? '2-digit' : undefined });
	};
	const who = (todo: Todo) => parseAssigneeId(todo.assignedTo);
	function dueWords(todo: Todo): string {
		const id = who(todo);
		return [todo.title, todo.status === 'done' && $_('gantt.done'), id && getPlannerUserName($plannerUserById, id), $_('gantt.due', { values: { date: day(todo.dueDate as number) } })].filter(Boolean).join(' · ');
	}
</script>

<div class="gantt">
	{#if showHeader}
		<header>
			<h2>{$_('gantt.title')}</h2>
			<p>{$_('gantt.hint')}</p>
		</header>
	{/if}

	{#if rows.length === 0}
		<EmptyState as="p" icon="clock" title={$_('gantt.empty')} />
	{:else}
		<div class="scroll">
			<div class="chart" style:min-width={`${180 + span.months.length * 88}px`}>
				<div class="months">
					{#each span.months as time (time)}<span style:left={`${at(time)}%`}>{month(time)}</span>{/each}
				</div>
				{#each rows as row (row.project.id)}
					<div class="name">
						<strong>{row.project.name}</strong>
						<span>{$_('gantt.progress', { values: { percent: row.percent, count: row.total } })}</span>
					</div>
					<div class="lane">
						{#each span.months as time (time)}<i class="rule" style:left={`${at(time)}%`}></i>{/each}
						{#each row.sprints as sprint (sprint.id)}
							<div class="sprint" style={place(sprint.startDate, sprint.endDate)} title={$_('gantt.sprint', { values: { name: sprint.name, start: day(sprint.startDate), end: day(sprint.endDate) } })}></div>
						{/each}
						<div class="bar" class:complete={row.total > 0 && row.percent === 100} style={place(row.start, row.end)} title={`${day(row.start)} – ${day(row.end)}`}>
							<span style:width={`${row.percent}%`}></span>
						</div>
						{#if row.due.length}
							<div class="due">
								{#each row.due.slice(0, MAX_MARKS) as todo (todo.id)}
									<span class="mark mark--{todo.priority}" class:done={todo.status === 'done'} style:left={`${at(todo.dueDate as number)}%`} title={dueWords(todo)}>
										<PlannerAvatar name={getPlannerUserName($plannerUserById, who(todo))} color={getPlannerUserColor($plannerUserById, who(todo))} src={shownUrl(getPlannerUserAvatarUrl($plannerUserById, who(todo)))} size="xs" />
									</span>
								{/each}
							</div>
						{/if}
						<i class="today" style:left={`${at(Date.now())}%`} title={$_('gantt.today')}></i>
					</div>
				{/each}
			</div>
		</div>
	{/if}
</div>

<style>
	.gantt {
		min-width: 0;
		color: var(--w-text);
	}
	header {
		margin-bottom: 16px;
	}
	h2,
	p {
		margin: 0;
	}
	h2 {
		font: var(--w-t-heading);
	}
	p {
		margin-top: 2px;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.scroll {
		overflow-x: auto;
	}
	.chart {
		display: grid;
		grid-template-columns: 180px minmax(0, 1fr);
	}
	.months {
		position: relative;
		grid-column: 2;
		height: 24px;
		overflow: hidden;
		color: var(--w-mute);
		font: var(--w-t-mono);
	}
	.months span {
		position: absolute;
		padding-left: 6px;
	}
	.name,
	.lane {
		border-top: var(--w-bw) solid var(--w-line);
	}
	.name {
		position: sticky;
		left: 0;
		z-index: 3;
		display: grid;
		align-content: center;
		gap: 2px;
		padding: 12px 12px 12px 0;
		background: var(--w-bg);
		font: var(--w-t-label);
	}
	.name strong {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.name span {
		color: var(--w-mute);
		font: var(--w-t-caption);
	}
	.lane {
		position: relative;
		display: grid;
		align-content: center;
		gap: 8px;
		min-height: 56px;
		padding: 12px 0;
	}
	.rule,
	.today,
	.sprint {
		position: absolute;
		top: 0;
		bottom: 0;
	}
	.rule {
		width: var(--w-bw);
		background: var(--w-line);
	}
	.today {
		z-index: 2;
		width: 2px;
		background: var(--w-sig);
	}
	.sprint {
		background: color-mix(in srgb, var(--w-text) 5%, transparent);
	}
	.bar {
		position: relative;
		z-index: 1;
		height: 10px;
		overflow: hidden;
		border-radius: var(--w-pill);
		background: color-mix(in srgb, var(--w-line-strong) 45%, var(--w-bg));
	}
	.bar span {
		display: block;
		height: 100%;
		background: var(--w-accent);
	}
	.bar.complete span {
		background: var(--w-ok);
	}
	.due {
		position: relative;
		z-index: 1;
		height: 24px;
	}
	.mark {
		position: absolute;
		display: grid;
		padding-bottom: 2px;
		border-bottom: 2px solid var(--w-line-strong);
		translate: -50% 0;
	}
	.mark--high {
		border-color: var(--w-warn);
	}
	.mark--urgent {
		border-color: var(--w-danger);
	}
	.mark.done {
		border-color: var(--w-ok);
		opacity: 0.6;
	}
</style>
