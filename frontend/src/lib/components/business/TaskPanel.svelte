<script lang="ts">
	/**
	 * Tasks (design contract §8.6, §7.21): My Planner's open tasks as a companion panel. In the
	 * shell's companion frame (panel id `planner-tasks`, `compact`) the frame owns row A (title,
	 * count, Unpin) and row B; this body is a filter row, the list and a quiet "Add task" row.
	 * Hosts without the frame (an in-surface split) get a small title row with Close, and register
	 * as an in-surface Tasks list so the Calendar's side list steps aside for them too.
	 * Locality (§9.3) is said once per screen: the Planner's row A says it while the Planner is
	 * on stage; beside any other page this panel is the entry point, so it says it under the filter.
	 *
	 * One task dialog everywhere: the title of a row and "Add task" open PlannerTaskDialog, the
	 * same dialog the board's New task uses. The checkbox completes a task, with Undo.
	 *
	 * A person's own cards from shared projects are listed too (business/projectDeadlines.ts), each with
	 * its project's name; they open and are ticked off in the project, and are never stored here.
	 *
	 * Svelte 4 (`export let`) — matches the business tree.
	 */
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
	import { onDestroy, onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { projects, updateTodo, type Todo } from '$lib/business';
	import { cardSaved, plannerTasks } from '$lib/business/projectDeadlines';
	import { isProjectTask, type ProjectTask } from '$lib/business/projectCalendar';
	import { tickProjectTask } from '$lib/business/projectTaskTick';
	import { businessSyncAvailable } from '$lib/business/sync';
	import { activeWorkspaceView } from '$lib/workspaceNavigationState';
	import { plannerUserById, getPlannerUserColor, getPlannerUserAvatarUrl, ensurePlannerDirectory } from '$lib/business/plannerUsers';
	import { dueLabel, priorityMark, spansSeveralProjects } from '$lib/business/plannerBoard';
	import { completeTask, startOfDay } from '$lib/business/plannerCalendar';
	import {
		TASKS_FILTERS,
		TASKS_PANEL_ID,
		emptyTasksWords,
		filterTasks,
		registerInSurfaceTasksList,
		tasksPanelFilter,
		type TasksFilter
	} from '$lib/business/plannerTasksPanel';
	import { flushBusinessStorage, plannerStorage } from '$lib/business/deviceStorage';
	import { setPanelFrameCount } from '$lib/workspacePanels';
	import { toast } from '$lib/toast';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Tooltip from '$lib/components/ui/Tooltip.svelte';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import EmptyState from '$lib/components/ui/EmptyState.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import { thing } from '$lib/context-menu/thing';
	import { taskThing } from '$lib/business/plannerThings';
	import PlannerAvatar from './PlannerAvatar.svelte';
	import PlannerTaskDialog from './PlannerTaskDialog.svelte';
	import ProjectCardEditor from './ProjectCardEditor.svelte';

	export let onClose: (() => void) | undefined = undefined;
	/** In the companion frame: no own title row (the frame names the panel and holds Unpin). */
	export let compact = false;
	/**
	 * Filter to start on for hosts without the frame (an in-surface split). The companion reads
	 * the shared filter that openPlannerTasksPanel() sets. 'upcoming' is the older name of 'week'.
	 */
	export let initialFilter: TasksFilter | 'upcoming' = 'all';

	ensurePlannerDirectory();

	let localFilter: TasksFilter = initialFilter === 'upcoming' ? 'week' : initialFilter;
	$: activeFilter = compact ? $tasksPanelFilter : localFilter;
	function setFilter(next: TasksFilter): void {
		if (compact) tasksPanelFilter.set(next);
		else localFilter = next;
	}

	const filterOptions = TASKS_FILTERS.map((option) =>
		option.value === 'week' ? { value: option.value, label: $_('tasks_panel.week_label'), title: $_('tasks_panel.week_title') } : { ...option }
	);

	let now = Date.now();
	const clock = setInterval(() => (now = Date.now()), 60_000);

	$: list = filterTasks($plannerTasks, activeFilter, now);
	$: showProjects = spansSeveralProjects(list);
	$: empty = emptyTasksWords(activeFilter);
	$: if (compact) setPanelFrameCount(TASKS_PANEL_ID, list.length);

	onDestroy(() => {
		clearInterval(clock);
		if (compact) setPanelFrameCount(TASKS_PANEL_ID, null);
	});

	// An in-surface list (no frame) counts as a Tasks list on screen while it is mounted.
	onMount(() => (compact ? undefined : registerInSurfaceTasksList()));

	// Beside another page the panel is where the person learns where these tasks live.
	$: sayLocality = compact && $activeWorkspaceView !== 'planner';
	$: locality = $businessSyncAvailable === true ? $_('locality.synced') : $_('locality.only_you_device');

	// ── the task dialog ──
	let dialogTodo: Todo | null = null;
	let creating = false;
	/** A project card opened from its row. */
	let openCard: ProjectTask['card'] | null = null;
	$: newDueDate = activeFilter === 'today' ? startOfDay(now).setHours(12) : undefined;

	function openTask(todo: Todo): void {
		if (isProjectTask(todo)) { openCard = todo.card; return; }
		creating = false;
		dialogTodo = todo;
	}
	function addTask(): void {
		dialogTodo = null;
		creating = true;
	}
	function closeDialog(): void {
		dialogTodo = null;
		creating = false;
	}

	function complete(todo: Todo, box: HTMLInputElement): void {
		if (isProjectTask(todo)) return void tickProjectTask(todo, box);
		const { patch, undo } = completeTask(todo);
		updateTodo(todo.id, patch);
		toast($_('tasks_panel.marked_done', { values: { title: todo.title } }), {
			action: $_('project_detail.undo'),
			onAction: () => updateTodo(todo.id, { status: undo.status, completedAt: undo.completedAt })
		});
	}

	function projectName(projectId: string | undefined, list = $projects): string {
		return projectId ? (list.find((p) => p.id === projectId)?.name ?? '') : '';
	}
	function assigneeId(todo: Todo): number | undefined {
		const id = todo.assignedTo ? Number.parseInt(String(todo.assignedTo), 10) : NaN;
		return Number.isFinite(id) ? id : undefined;
	}
	function hours(minutes: number | undefined): string {
		if (!minutes || minutes <= 0) return '';
		const value = minutes / 60;
		return $_('tasks_panel.hours_short', { values: { value: Number.isInteger(value) ? value : value.toFixed(1) } });
	}
</script>

<div class="task-panel" class:task-panel--frame={compact}>
	{#if !compact}
		<header class="tp-head">
			<h2 class="tp-title">{$_('project_detail.figure_tasks')} <span class="tp-count">{list.length}</span></h2>
			{#if onClose}
				<Tooltip text={$_('tasks_panel.close')}>
					<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('tasks_panel.close')} on:click={onClose}><Icon name="x" /></button>
				</Tooltip>
			{/if}
		</header>
	{/if}

	<div class="tp-tools">
		<Segmented label={$_('tasks_panel.show')} options={filterOptions} value={activeFilter} onchange={setFilter} class="tp-filter" />
		{#if sayLocality}<p class="tp-where">{locality}</p>{/if}
	</div>

	{#if $plannerStorage.loaded && $plannerStorage.error}
		<Notice title={$_('planner.cannot_save_title')} text={$_('tasks_panel.cannot_save')} onretry={() => void flushBusinessStorage()} retryLabel={$_('planner.retry_save')} />
	{/if}
	<div class="tp-body">
		{#if list.length === 0}
			<EmptyState icon="checkSquare" as="h3" title={empty.title} text={empty.text} action={$_('planner.add_task')} onaction={addTask} class="tp-empty" />
		{:else}
			<ul class="tp-list" aria-label={list.length === 1 ? $_('tasks_panel.one') : $_('tasks_panel.many', { values: { count: list.length } })}>
				{#each list as todo (todo.id)}
					{@const due = dueLabel(todo, now)}
					{@const mark = priorityMark(todo.priority)}
					{@const person = assigneeId(todo)}
					{@const project = isProjectTask(todo) ? todo.projectName : showProjects ? projectName(todo.projectId, $projects) : ''}
					<li class="tp-row" use:thing={taskThing(todo, { open: () => openTask(todo) })}>
						<input type="checkbox" class="w-check tp-row__check" aria-label={$_('tasks_panel.mark_done', { values: { title: todo.title } })} checked={false} on:change={(event) => complete(todo, event.currentTarget)} />
						<div class="tp-row__text">
							<button type="button" class="tp-row__title" on:click={() => openTask(todo)}>{todo.title}</button>
							{#if due || mark || project || todo.estimatedMinutes}
								<div class="tp-row__meta">
									{#if due}
										<span class="tp-meta tp-meta--due" class:is-overdue={due.tone === 'overdue'} title={due.title}>
											<Icon name="calendar" size={14} />{due.text}
										</span>
									{/if}
									{#if mark}
										<span class="tp-meta tp-meta--mark"><span class="w-dot w-dot--{mark.tone}" aria-hidden="true"></span>{mark.word}</span>
									{/if}
									{#if project}<span class="tp-meta">{project}</span>{/if}
									{#if todo.estimatedMinutes}<span class="tp-meta">{hours(todo.estimatedMinutes)}</span>{/if}
								</div>
							{/if}
						</div>
						{#if person}
							{@const name = $plannerUserById.get(person)?.username ?? ''}
							<span class="tp-row__who" title={name ? $_('tasks_panel.assigned_to', { values: { name } }) : undefined}>
								<PlannerAvatar {name} color={getPlannerUserColor($plannerUserById, person)} src={shownUrl(getPlannerUserAvatarUrl($plannerUserById, person))} size="sm" label={name ? $_('tasks_panel.assigned_to', { values: { name } }) : ''} />
							</span>
						{/if}
					</li>
				{/each}
			</ul>
			<button type="button" class="tp-add" on:click={addTask}><Icon name="plus" size={16} />{$_('planner.add_task')}</button>
		{/if}
	</div>
</div>

{#if dialogTodo || creating}
	<PlannerTaskDialog todo={dialogTodo} dueDate={creating ? newDueDate : undefined} onclose={closeDialog} />
{/if}

{#if openCard}
	<ProjectCardEditor channelId={openCard.channelId} taskId={openCard.taskId} onsaved={cardSaved} onclose={() => (openCard = null)} />
{/if}
