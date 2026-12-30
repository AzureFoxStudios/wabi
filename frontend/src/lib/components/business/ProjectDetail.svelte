<script lang="ts">
	import { _ } from '$lib/i18n';
	/**
	 * My Planner — one project (design contract §8.6). A crumb row ("Projects › A field guide to
	 * belonging", with the project-tree toggle), the serif title with the project's colour as a dot
	 * (user data: a dot only), then one tools row: the Overview | Board | Reports segment,
	 * "Add sub-project", "New sprint" (always visible; a default button, because the masthead's
	 * New is this view's one ink primary, §7.1) and ⋯ (Edit project, Delete project).
	 * Every count on the page (the facts line, Overview and the Reports figures) takes the same
	 * tasks: this project and its sub-projects. Only the burndown is this project's own tasks (the
	 * store draws it per project), and says so when the project has sub-projects.
	 *
	 * - Overview: ProjectOverview (progress, next deadlines, work in progress, sub-projects).
	 * - Board: this project's tasks by lane, rows that open the task dialog; each lane adds a task
	 *   to this project.
	 * - Reports: the sprint line, four quiet figures, the burndown on roles (remaining in
	 *   --w-accent, done in --w-ok, the ideal dashed in --w-line-strong) or, when no task has a
	 *   time estimate, a plain sentence instead of a chart of guessed hours; and the Gantt chart.
	 *   The chart is drawn at the width it is shown at (one user unit is one pixel), so its 11px
	 *   labels stay 11px on a phone and on a wide stage.
	 *
	 * Svelte 4 (`export let`) — matches the business tree.
	 */
	import { projects, todos, sprints, visibleKanbanColumns, updateTodo, generateBurnChartData } from '$lib/business/store';
	import type { Project, Sprint, BurnChartDataPoint, Todo, TodoStatus } from '$lib/business/types';
	import { projectTasks } from '$lib/business/projectHierarchy';
	import { dueLabel, laneLabel, priorityMark } from '$lib/business/plannerBoard';
	import { completeTask } from '$lib/business/plannerCalendar';
	import { hasEstimates, progressWords, projectPath, projectStatus } from '$lib/business/plannerProjects';
	import { toast } from '$lib/toast';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { thing, type Thing } from '$lib/context-menu/thing';
	import { taskThing } from '$lib/business/plannerThings';
	import Tooltip from '$lib/components/ui/Tooltip.svelte';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import Menu from '$lib/components/ui/Menu.svelte';
	import EmptyState from '$lib/components/ui/EmptyState.svelte';
	import type { MenuEntry } from '$lib/components/context-menu/ContextMenu.svelte';
	import GanttChart from './GanttChart.svelte';
	import ProjectOverview from './ProjectOverview.svelte';
	import PlannerTaskDialog from './PlannerTaskDialog.svelte';

	export let selectedProject: Project;
	export let isReadOnly = false;
	export let onOpenProjectModal: (project?: Project, parentId?: string) => void = () => {};
	export let projectMenu: (project: Project) => Thing;
	export let onDeleteProject: (project: Project) => void = () => {};
	export let onOpenSprintModal: (sprint?: Sprint) => void = () => {};
	export let onSelectProject: (project: Project) => void = () => {};
	/** Back to the inventory (the crumb's "Projects"). */
	export let onBack: () => void = () => {};
	/** The project tree beside the page, and its toggle. */
	export let treeOpen = false;
	export let onToggleTree: () => void = () => {};

	type DetailView = 'overview' | 'board' | 'reports';
	let detailView: DetailView = 'overview';
	const detailViews = [
		{ value: 'overview' as const, label: $_('project_detail.tab_overview') },
		{ value: 'board' as const, label: $_('project_detail.tab_board') },
		{ value: 'reports' as const, label: $_('project_detail.tab_reports') }
	];
	let activeTab: 'burndown' | 'gantt' = 'burndown';
	const chartTabs = [
		{ value: 'burndown' as const, label: $_('project_detail.chart_burndown') },
		{ value: 'gantt' as const, label: $_('project_detail.chart_gantt') }
	];
	/** Burn range control: auto (sprint/project) or fixed windows. */
	let burnRange: 'auto' | '30d' | '90d' = 'auto';

	/** The chart's width is the width it is shown at (bound below), never scaled text. */
	const CHART_MAX = 760;
	const CHART_MIN = 280;
	let burnFrameWidth = 600;
	$: chartWidth = Math.round(Math.min(CHART_MAX, Math.max(CHART_MIN, burnFrameWidth || 600)));
	const chartHeight = 250;
	const chartPadding = 40;
	const dateFormat = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
	const axisFormat = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' });

	function formatDate(timestamp: number): string {
		return dateFormat.format(new Date(timestamp));
	}

	function getProjectSprints(projectId: string) {
		return $sprints.filter((s) => s.projectId === projectId);
	}

	function getActiveOrNextSprint(projectId: string): Sprint | null {
		const projectSprints = getProjectSprints(projectId);
		const now = Date.now();
		const activeSprint = projectSprints.find((s) => s.startDate <= now && s.endDate >= now);
		if (activeSprint) return activeSprint;
		const upcomingSprints = projectSprints.filter((s) => s.startDate > now).sort((a, b) => a.startDate - b.startDate);
		return upcomingSprints[0] || null;
	}

	// ── the project's tasks (this project and its sub-projects) ──
	$: path = projectPath($projects, selectedProject);
	$: status = projectStatus(selectedProject.status);
	$: scopeTasks = projectTasks($projects, $todos, selectedProject.id);
	$: ownTasks = $todos.filter((t) => t.projectId === selectedProject.id);
	// The same tasks as the facts line and Overview: this project and its sub-projects.
	$: doneCount = scopeTasks.filter((t) => t.status === 'done').length;
	$: progressCount = scopeTasks.filter((t) => t.status === 'in_progress').length;
	$: progress = scopeTasks.length ? Math.round((doneCount / scopeTasks.length) * 100) : 0;
	$: hasSubprojects = $projects.some((p) => p.parentId === selectedProject.id);
	$: lanes = $visibleKanbanColumns.map((column) => ({
		id: column.id as TodoStatus,
		label: laneLabel(column),
		tasks: scopeTasks.filter((t) => t.status === column.id)
	}));

	// ── sprints and the burndown ──
	$: activeSprint = (void $sprints, getActiveOrNextSprint(selectedProject.id));
	$: hasSprints = (void $sprints, getProjectSprints(selectedProject.id).length > 0);
	$: burnStart =
		burnRange === '30d'
			? Date.now() - 30 * 24 * 60 * 60 * 1000
			: burnRange === '90d'
				? Date.now() - 90 * 24 * 60 * 60 * 1000
				: activeSprint?.startDate || selectedProject.startDate || selectedProject.createdAt;
	$: burnEnd =
		burnRange === '30d' || burnRange === '90d' ? Date.now() : activeSprint?.endDate || selectedProject.targetEndDate || Date.now();
	$: burnChartData = (void $todos, generateBurnChartData(selectedProject.id, burnStart, Math.max(burnStart + 24 * 60 * 60 * 1000, burnEnd)));
	$: latestBurnPoint = burnChartData.length ? burnChartData[burnChartData.length - 1] : null;
	$: estimated = hasEstimates(ownTasks);
	$: burnRanges = [
		{ value: 'auto' as const, label: activeSprint ? activeSprint.name : $_('project_detail.project_dates'), title: $_('project_detail.burn_title') },
		{ value: '30d' as const, label: $_('project_detail.days_30') },
		{ value: '90d' as const, label: $_('project_detail.days_90') }
	];

	function formatHours(value: number | undefined): string {
		const hours = value || 0;
		return $_('project_detail.hours_suffix', { values: { n: Number.isInteger(hours) ? hours : hours.toFixed(1) } });
	}

	function generateChartPath(data: BurnChartDataPoint[], key: 'remainingPoints' | 'completedPoints', chartWidth: number): string {
		if (data.length === 0) return '';
		const maxPoints = Math.max(...data.map((d) => d.totalPoints), 1);
		const xScale = (chartWidth - chartPadding * 2) / Math.max(data.length - 1, 1);
		const yScale = (chartHeight - chartPadding * 2) / maxPoints;
		return data
			.map((point, i) => {
				const x = chartPadding + i * xScale;
				const y = chartHeight - chartPadding - point[key] * yScale;
				return `${i === 0 ? 'M' : 'L'} ${x} ${y}`;
			})
			.join(' ');
	}

	function generateIdealLine(data: BurnChartDataPoint[], chartWidth: number): string {
		if (data.length === 0) return '';
		const totalPoints = data[0]?.totalPoints || 0;
		const maxPoints = Math.max(...data.map((d) => d.totalPoints), 1);
		const yScale = (chartHeight - chartPadding * 2) / maxPoints;
		const startY = chartHeight - chartPadding - totalPoints * yScale;
		return `M ${chartPadding} ${startY} L ${chartWidth - chartPadding} ${chartHeight - chartPadding}`;
	}

	$: maxScope = burnChartData.length ? Math.max(...burnChartData.map((d) => d.totalPoints), 1) : 1;

	// ── ⋯ project actions ──
	$: moreItems = [
		{ id: 'edit', label: $_('project_detail.edit_project'), icon: 'pencil', disabled: isReadOnly, hint: isReadOnly ? $_('project_detail.read_only_here') : undefined, onSelect: () => onOpenProjectModal(selectedProject) },
		{ id: 'sep', type: 'separator', label: '' },
		{ id: 'delete', label: $_('project_detail.delete_project'), icon: 'trash', danger: true, disabled: isReadOnly, onSelect: () => onDeleteProject(selectedProject) }
	] satisfies MenuEntry[];

	// ── tasks on the Board ──
	let dialogTodo: Todo | null = null;
	let newTaskLane: TodoStatus | null = null;

	function complete(todo: Todo): void {
		if (isReadOnly) return;
		const { patch, undo } = completeTask(todo);
		updateTodo(todo.id, patch);
		toast($_('project_detail.marked_done', { values: { title: todo.title } }), {
			action: $_('project_detail.undo'),
			onAction: () => updateTodo(todo.id, { status: undo.status, completedAt: undo.completedAt })
		});
	}
</script>

<div class="pj-detail">
	<nav class="pj-crumb" aria-label={$_('places.project')}>
		<Tooltip text={treeOpen ? $_('project_detail.tree_hide') : $_('project_detail.tree_show')}>
			<button type="button" class="w-ibtn pj-crumb__tree" aria-label={$_('project_detail.project_tree')} aria-pressed={treeOpen} on:click={onToggleTree}>
				<Icon name="sidebarLeft" />
			</button>
		</Tooltip>
		<ol class="pj-crumb__list">
			<li><button type="button" class="pj-crumb__link" on:click={onBack}>{$_('project_detail.projects_crumb')}</button></li>
			{#each path as parent (parent.id)}
				<li>
					<Icon name="chevRight" size={14} class="pj-crumb__sep" />
					<button type="button" class="pj-crumb__link" on:click={() => onSelectProject(parent)}>{parent.name}</button>
				</li>
			{/each}
			<li>
				<Icon name="chevRight" size={14} class="pj-crumb__sep" />
				<span class="pj-crumb__here" aria-current="page">{selectedProject.name}</span>
			</li>
		</ol>
	</nav>

	<header class="pj-head">
		<h2 class="pj-title">
			<span class="pj-dot pj-dot--title" style:--project={selectedProject.color} aria-hidden="true"></span>
			<span>{selectedProject.name}</span>
		</h2>
		<p class="pj-facts">
			<span class="pj-facts__status"><span class="w-dot w-dot--{status.tone}" aria-hidden="true"></span>{status.word}</span>
			<span>{progressWords({ total: scopeTasks.length, done: doneCount })}</span>
			{#if selectedProject.targetEndDate}<span>{$_('project_detail.target_date', { values: { date: formatDate(selectedProject.targetEndDate) } })}</span>{/if}
		</p>
		{#if selectedProject.description}
			<p class="pj-desc">{selectedProject.description}</p>
		{/if}
	</header>

	<div class="pj-tools">
		<Segmented label={$_('project_detail.project_view_label')} options={detailViews} bind:value={detailView} />
		<div class="pj-tools__end">
			<button type="button" class="w-btn" on:click={() => onOpenProjectModal(undefined, selectedProject.id)} disabled={isReadOnly} title={isReadOnly ? $_('project_detail.read_only_subprojects') : undefined}>
				<Icon name="plus" size={16} />{$_('project_detail.add_subproject')}
			</button>
			<button type="button" class="w-btn" on:click={() => onOpenSprintModal()} disabled={isReadOnly} title={isReadOnly ? $_('project_detail.read_only_sprints') : undefined}>
				<Icon name="plus" size={16} />{$_('planner.new_sprint')}
			</button>
			<Menu label={$_('project_detail.project_actions')} triggerLabel={$_('project_detail.project_actions')} class="w-ibtn" align="end" heading={selectedProject.name} items={moreItems}>
				<Icon name="more" />
			</Menu>
		</div>
	</div>

	{#if detailView === 'overview'}
		<ProjectOverview {projectMenu} project={selectedProject} {onSelectProject} />
	{:else if detailView === 'board'}
		<!-- This project's tasks by lane; a title opens the task, the checkbox completes it. -->
		<div class="pj-board">
			{#each lanes as lane (lane.id)}
				<section class="pj-lane" aria-labelledby={`pj-lane-${lane.id}`}>
					<h3 class="pj-lane__head" id={`pj-lane-${lane.id}`}>{lane.label} <span class="pj-lane__count">{lane.tasks.length}</span></h3>
					{#if lane.tasks.length}
						<ul class="pj-rows">
							{#each lane.tasks as task (task.id)}
								{@const due = dueLabel(task)}
								{@const mark = task.status === 'done' ? null : priorityMark(task.priority)}
								<li class="pj-row" class:is-done={task.status === 'done'} use:thing={taskThing(task, { open: () => (dialogTodo = task), readOnly: isReadOnly })}>
									{#if task.status === 'done'}
										<Icon name="check" size={16} class="pj-row__done" />
									{:else}
										<input type="checkbox" class="w-check" aria-label={$_('project_detail.mark_done_label', { values: { title: task.title } })} checked={false} disabled={isReadOnly} on:change={() => complete(task)} />
									{/if}
									<button type="button" class="pj-row__title" on:click={() => (dialogTodo = task)}>{task.title}</button>
									<span class="pj-row__meta">
										{#if mark}<span class="pj-row__mark"><span class="w-dot w-dot--{mark.tone}" aria-hidden="true"></span>{mark.word}</span>{/if}
										{#if due}<span class="pj-row__due" class:is-overdue={due.tone === 'overdue'} title={due.title}>{due.text}</span>{/if}
									</span>
								</li>
							{/each}
						</ul>
					{/if}
					{#if !isReadOnly}
						<button type="button" class="pj-lane__add" on:click={() => (newTaskLane = lane.id)} aria-label={$_('planner.add_task_to', { values: { lane: lane.label } })}>
							<Icon name="plus" size={16} />{$_('planner.add_task')}
						</button>
					{/if}
				</section>
			{/each}
		</div>
	{:else}
		<div class="pj-reports">
			<!-- Sprints: what is running, or a plain sentence; "New sprint" is always in the tools row. -->
			<section class="pj-sprint" aria-label={$_('project_detail.sprint_region')}>
				{#if activeSprint}
					<div class="pj-sprint__line">
						<span class="w-kicker">{activeSprint.startDate <= Date.now() ? $_('project_detail.active_sprint') : $_('project_detail.next_sprint')}</span>
						<span class="pj-sprint__name">{activeSprint.name}</span>
						<span class="pj-sprint__range">{formatDate(activeSprint.startDate)} – {formatDate(activeSprint.endDate)}</span>
						<button type="button" class="w-btn w-btn--sm" on:click={() => onOpenSprintModal(activeSprint ?? undefined)}>{$_('project_detail.edit_sprint')}</button>
					</div>
					{#if activeSprint.goals?.length}
						<ul class="pj-goals" aria-label={$_('project_detail.sprint_goals')}>
							{#each activeSprint.goals as goal}<li>{goal}</li>{/each}
						</ul>
					{/if}
				{:else}
					<p class="pj-sprint__none">
						{hasSprints ? $_('project_detail.no_sprint_running') : $_('project_detail.no_sprints_yet')}
						{$_('project_detail.plan_sprint_hint')}
					</p>
				{/if}
			</section>

			<dl class="pj-figures">
				<div class="pj-figure"><dt>{$_('project_detail.figure_tasks')}</dt><dd>{scopeTasks.length}</dd></div>
				<div class="pj-figure"><dt>{$_('login.wizard.step_done')}</dt><dd>{doneCount}</dd></div>
				<div class="pj-figure"><dt>{$_('project_detail.figure_in_progress')}</dt><dd>{progressCount}</dd></div>
				<div class="pj-figure">
					<dt>{$_('project_detail.figure_progress')}</dt>
					<dd>{progress}%</dd>
					<span class="pj-bar pj-bar--figure" aria-hidden="true"><span class="pj-bar__fill" style:width={`${progress}%`}></span></span>
				</div>
			</dl>

			{#if selectedProject.startDate || selectedProject.targetEndDate}
				<p class="pj-timeline">
					{#if selectedProject.startDate}<span>{$_('office.editor.started', { values: { date: formatDate(selectedProject.startDate) } })}</span>{/if}
					{#if selectedProject.targetEndDate}<span>{$_('project_detail.target_date', { values: { date: formatDate(selectedProject.targetEndDate) } })}</span>{/if}
				</p>
			{/if}

			<section class="pj-charts" aria-labelledby="pj-charts-title">
				<div class="pj-charts__head">
					<h3 class="pj-charts__title" id="pj-charts-title">{$_('project_detail.analysis')}</h3>
					<Segmented label={$_('project_detail.chart_label')} options={chartTabs} bind:value={activeTab} />
				</div>

				{#if activeTab === 'burndown'}
					{#if !estimated}
						<EmptyState
							icon="clock"
							as="p"
							title={$_('project_detail.add_estimates_title')}
							text={$_('project_detail.add_estimates_text')}
							class="pj-empty"
						/>
					{:else if burnChartData.length > 1}
						<div class="pj-burn">
							<div class="pj-burn__top">
								<p class="pj-burn__facts">
									<span>{$_('project_detail.remaining')} <strong>{formatHours(latestBurnPoint?.remainingPoints)}</strong></span>
									<span>{$_('project_detail.scope')} <strong>{formatHours(burnChartData[0]?.totalPoints)}</strong></span>
								</p>
								<Segmented label={$_('project_detail.burndown_range')} options={burnRanges} bind:value={burnRange} />
							</div>
							{#if hasSubprojects}
								<p class="pj-burn__note">{$_('project_detail.burn_note')}</p>
							{/if}
							<div class="pj-burn__frame" bind:clientWidth={burnFrameWidth}>
								<svg class="pj-burn__chart" width={chartWidth} height={chartHeight} viewBox="0 0 {chartWidth} {chartHeight}" role="img" aria-label={$_('project_detail.burn_aria', { values: { remaining: formatHours(latestBurnPoint?.remainingPoints), scope: formatHours(burnChartData[0]?.totalPoints) } })}>
									<g class="pj-burn__grid">
										{#each [0, 0.25, 0.5, 0.75, 1] as ratio}
											{@const y = chartHeight - chartPadding - ratio * (chartHeight - chartPadding * 2)}
											<line x1={chartPadding} y1={y} x2={chartWidth - chartPadding} y2={y} />
											<text x={chartPadding - 8} y={y + 4} text-anchor="end">{formatHours(maxScope * ratio)}</text>
										{/each}
									</g>
									<path class="pj-burn__ideal" d={generateIdealLine(burnChartData, chartWidth)} />
									<path class="pj-burn__remaining" d={generateChartPath(burnChartData, 'remainingPoints', chartWidth)} />
									<path class="pj-burn__done" d={generateChartPath(burnChartData, 'completedPoints', chartWidth)} />
									<g class="pj-burn__axis">
										<text x={chartPadding} y={chartHeight - chartPadding + 20} text-anchor="start">{axisFormat.format(new Date(burnChartData[0].date))}</text>
										<text x={chartWidth - chartPadding} y={chartHeight - chartPadding + 20} text-anchor="end">{axisFormat.format(new Date(burnChartData[burnChartData.length - 1].date))}</text>
									</g>
								</svg>
							</div>
							<ul class="pj-legend">
								<li><span class="pj-legend__key pj-legend__key--remaining" aria-hidden="true"></span>{$_('project_detail.remaining_hours')}</li>
								<li><span class="pj-legend__key pj-legend__key--done" aria-hidden="true"></span>{$_('project_detail.done_hours')}</li>
								<li><span class="pj-legend__key pj-legend__key--ideal" aria-hidden="true"></span>{$_('project_detail.ideal')}</li>
							</ul>
						</div>
					{:else}
						<EmptyState icon="clock" as="p" title={$_('project_detail.not_enough_days_title')} text={$_('project_detail.not_enough_days_text')} class="pj-empty" />
					{/if}
				{:else}
					<GanttChart selectedProjectId={selectedProject.id} />
				{/if}
			</section>
		</div>
	{/if}
</div>

{#if dialogTodo}
	<PlannerTaskDialog todo={dialogTodo} {isReadOnly} onclose={() => (dialogTodo = null)} />
{:else if newTaskLane}
	<PlannerTaskDialog todo={null} status={newTaskLane} projectId={selectedProject.id} onclose={() => (newTaskLane = null)} />
{/if}
