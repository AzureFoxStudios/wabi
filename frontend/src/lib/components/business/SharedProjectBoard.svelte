<script lang="ts" module>
	import { laterPart } from '$lib/laterPart';
	/** Not needed for the first look at the cards (laterPart.ts). */
	const cardDialog = laterPart(() => import('./ProjectCardDialog.svelte'), import.meta.url);
	const table = laterPart(() => import('./ProjectTable.svelte'), import.meta.url);
</script>

<script lang="ts">
	import { _, dateLocale } from '$lib/i18n';
	import { onMount, type ComponentProps } from 'svelte';
	import { getAuthToken, getStoredDbUserId, onAuthSessionCleared } from '$lib/authSession';
	import { fetchChannel } from '$lib/api/channelAccess';
	import { lineFailed } from '$lib/channelMembership';
	import { getServerUrl } from '$lib/serverUrl';
	import { showToast } from '$lib/toast';
	import { ArrivedBefore, whyNot, WorkflowError } from '$lib/business/projectRefusal';
	import { changeCard, createCard } from '$lib/business/projectCardApi';
	import { forgetCards, readCards, readTexts, withTexts } from '$lib/business/cardReads';
	import { withNewVersions } from '$lib/business/cardHistory';
	import { ProjectCardQueue, type CardBatch } from '$lib/business/projectCardQueue';
	import { projectColumns } from '$lib/business/projectColumns';
	import { readProjectPeople } from '$lib/business/projectPeople';
	import type { Todo, TodoStatus } from '$lib/business/types';
	import { watchRoom, type RoomWatch } from '$lib/roomChanges';
	import { cardFace } from '$lib/business/cardFace';
	import { ensurePlannerDirectory, plannerUserById } from '$lib/business/plannerUsers';
	import type { BurnRevision } from '$lib/business/projectBurndown';
	import { isShort, startOf, type cardFields, type ListedCard, type ProjectCard, type ProjectMember } from '$lib/business/sharedCards';
	import Icon from '$lib/components/ui/Icon.svelte';
	import LoadLine from '$lib/components/ui/LoadLine.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import Tooltip from '$lib/components/ui/Tooltip.svelte';
	import { pendingNav, takePendingNav } from '$lib/pendingNav';
	import { toast } from '$lib/toast';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import { archiving, cardText, cardThing, moveTo } from '$lib/business/plannerThings';
	import ProjectColors from './ProjectColors.svelte';
	import ProjectWeekNav from './ProjectWeekNav.svelte';
	import { tableRows } from '$lib/business/projectTable';
	import { defaultLens, throughLens, groupKey, ink } from '$lib/business/projectColors';
	let lens = defaultLens();
	let view = 'cards';
	/** The Table and the Timeline share both; the lanes use neither. */
	let query = '';
	let week = new Date();
	$: views = [
		{ value: 'cards', label: $_('spb.cards_view') },
		{ value: 'table', label: $_('spb.table_view') },
		{ value: 'timeline', label: $_('spb.timeline_view') }
	];
	import KanbanBoardColumns from './KanbanBoardColumns.svelte';
	import NewCardStack from './NewCardStack.svelte';
	import ProjectBurndown from './ProjectBurndown.svelte';
	import ProjectMap from './ProjectMap.svelte';
	import WholeCard from './WholeCard.svelte';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import Later from '$lib/components/ui/Later.svelte';

	export let channelId: string;
	/** A card another page of the project asked for: it opens once the board is there. */
	export let openTaskId: string | null = null;
	/** Another page wants the new card that was begun here to be open again. */
	export let openNew = false;
	export let onOpened: () => void = () => {};

	$: columns = projectColumns($_);
	let tasks: ListedCard[] = [];
	let members: ProjectMember[] = [];
	let loading = true;
	let saving = false;
	let error = '';
	let modalOpen = false;
	let editing: ListedCard | null = null;
	let newStatus: TodoStatus | undefined;
	let showBurn = false;
	let history: BurnRevision[] = [];
	let historyError = '';
	let dragOverColumn: TodoStatus | null = null;
	let draggedId = '';
	let draggingId: string | null = null;
	let dragMark: ReturnType<typeof setTimeout> | null = null;
	let showOverview = readOverview();
	let tableOverview = false;
	$: overviewVisible = view === 'cards' ? showOverview : tableOverview;
	let requestEpoch = 0;
	let shown = false;
	let showScrapped = false;
	let currentUserId: number | null = null;
	let board: HTMLElement;
	let server = '';
	let tracker: ProjectCardQueue | null = null;
	/** The visit whose names are being asked for: one round at a time. */
	let askingFor: ProjectCardQueue | null | undefined;
	/** Asked for meanwhile: somebody may have joined after the answer was made. */
	let askAgain = false;
	let batch: CardBatch | null = null;

	$: visibleTasks = tasks.filter(task => !task.isArchived && task.status !== 'archived');
	$: visibleColumns = columns.filter(column => column.id !== 'scrapped' || showScrapped);
	$: trackedTasks = visibleTasks.filter(task => task.status !== 'scrapped');
	$: doneCount = trackedTasks.filter(task => task.status === 'done').length;
	$: workingCount = trackedTasks.filter(task => task.status === 'in_progress').length;
	$: listed = showScrapped ? visibleTasks : trackedTasks;
	/** Made anew with the list of people: cards that came first would keep "Member #6" otherwise. */
	$: nameOf = (id: Parameters<typeof getAssigneeName>[0]) => getAssigneeName(id, members);
	// New functions when the names, the colours or the language change, and those can come after the cards. One written in the markup
	// stays the same, and so did what the cards say.
	$: workingLabel = (todo: Pick<Todo, 'id'>): string => {
		const task = tasks.find((item) => item.taskId === todo.id);
		return task?.assigneeUserId != null && task.status === 'in_progress' ? $_('spb.is_working', { values: { name: nameOf(task.assigneeUserId) } }) : '';
	};
	$: assigneeColor = (id: number | undefined): string => (id && $plannerUserById.get(id)?.color) || '';
	$: assigneePicture = (id: number | undefined): string | undefined => (id ? $plannerUserById.get(id)?.profile_picture : undefined);
	$: claimLabel = (todo: Todo): string => todo.assignedTo ? $_('spb.start_working') : $_('spb.claim_task');
	$: hoursOf = (minutes: number | null | undefined): string => minutes == null ? '' : $_('kan.est_hours', { values: { hours: minutes / 60 } });
	$: faceFor = (todo: Pick<Todo, 'id'>) => faceOf(todo.id, tasks, $dateLocale);
	$: rows = tableRows(listed, lens, query, card => card.assigneeUserId == null ? $_('kan.opt_unassigned') : getAssigneeName(card.assigneeUserId, members));
	$: scrappedCount = visibleTasks.filter(task => task.status === 'scrapped').length;
	$: completionPercent = trackedTasks.length ? Math.round(doneCount / trackedTasks.length * 100) : 0;
	$: sortedTodosByColumn = Object.fromEntries(columns.map(column => [column.id,
		throughLens(visibleTasks.filter(task => task.status === column.id), lens).map(toTodo)])) as Record<TodoStatus, Todo[]>;

	function toTodo(task: ListedCard): Todo {
		return {
			id: task.taskId, title: task.title, description: startOf(task),
			status: task.status, priority: task.priority,
			createdAt: Math.floor(task.createdAtMicros / 1000),
			updatedAt: Math.floor(task.updatedAtMicros / 1000),
			createdBy: String(task.createdByUserId),
			...(task.dueDateMillis != null ? { dueDate: task.dueDateMillis } : {}),
			...(task.humanEstimateMinutes != null ? { estimatedMinutes: task.humanEstimateMinutes } : {}),
			...(task.assigneeUserId != null ? { assignedTo: String(task.assigneeUserId) } : {})
		};
	}

	function headers(): Record<string, string> {
		const token = getAuthToken();
		return { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) };
	}
	function path(taskId = ''): string {
		return `${getServerUrl()}/api/projects/${encodeURIComponent(channelId)}/tasks${taskId ? `/${encodeURIComponent(taskId)}` : ''}`;
	}
	// ProjectWorkspace keys the board by channel. A sign-out or server change
	// can also retire a visit while its requests are still in flight.
	function resetVisit(): void {
		requestEpoch++;
		tracker = null;
		batch = null;
		server = '';
		currentUserId = null;
		tasks = []; members = []; history = []; shown = false;
		modalOpen = false; editing = null;
	}
	function currentVisit(owner: ProjectCardQueue | null): boolean {
		return owner === tracker && server === getServerUrl() && currentUserId === getStoredDbUserId(server);
	}
	async function loadMembers(): Promise<void> {
		const owner = tracker;
		if (askingFor === owner) { askAgain = true; return; }
		askingFor = owner;
		askAgain = false;
		let people: ProjectMember[] | null = null;
		try {
			people = await readProjectPeople(server, channelId, () => currentVisit(owner));
			members = people ?? members;
		} catch { /* The next look at the board asks again. */ }
		if (askingFor !== owner) return;
		askingFor = undefined;
		if (people && askAgain) void loadMembers();
	}
	/** When only the line fails or the server is busy, the board already on screen stays. `quiet` is a look nobody asked for: it says nothing then. `anew`: nothing that is here already counts. */
	async function load({ quiet = false, anew = false } = {}): Promise<void> {
		const origin = getServerUrl();
		const user = getStoredDbUserId(origin);
		if (server !== origin || user !== currentUserId) {
			resetVisit();
			server = origin;
			currentUserId = user;
			if (user != null) tracker = new ProjectCardQueue(origin, user, channelId);
			void loadMembers();
		} else if (!members.length) void loadMembers();
		const owner = tracker;
		const epoch = ++requestEpoch;
		let answered = false, refused = false;
		if (anew) forgetCards(origin, user, channelId);
		try {
			const { response, cards } = await readCards<ListedCard>(origin, user, channelId, (query) => fetchChannel(channelId, `${path()}${query}`, { headers: headers() }));
			answered = true;
			refused = response.status === 401 || response.status === 403 || response.status === 404;
			if (!response.ok) throw new Error(response.status === 403 ? $_('project_schedule.access_removed') : $_('spb.load_failed_status', { values: { status: response.status } }));
			if (epoch !== requestEpoch || !currentVisit(owner)) return;
			if (!cards) throw new Error($_('spb.load_failed'));
			tasks = cards;
			shown = true;
			const update = owner?.observe(tasks);
			if (update) {
				batch = update;
				// A new member may have joined since the board opened.
				const arrivals = new Set(update.added);
				if (tasks.some(task => arrivals.has(task.taskId) && !members.some(member => member.id === task.createdByUserId))) void loadMembers();
			}
			if (overviewVisible || showBurn) followHistory(anew);
			error = '';
		} catch (cause) {
			if (epoch !== requestEpoch || !currentVisit(owner)) return;
			const noAnswer = lineFailed(cause);
			const stays = shown && !refused && (quiet || answered || noAnswer);
			if (stays && quiet) return;
			if (!stays) { tasks = []; shown = false; }
			error = cause instanceof Error && !noAnswer ? cause.message : $_('spb.load_failed');
		} finally {
			if (epoch === requestEpoch) loading = false;
		}
	}
	/** The words looked for can be in the text of a finished card, and those texts come only now. */
	let searching = false, searchFailed = false;
	/** The list that was filled up last. Asked once for each: one that changed meanwhile comes with the next look. */
	let filled: ListedCard[] | null = null;
	$: if (view !== 'cards' && query.trim() && !searching && !searchFailed && tasks !== filled && tasks.some(isShort)) void bringTexts();
	$: if (!query.trim()) searchFailed = false;
	async function bringTexts(): Promise<void> {
		const owner = tracker;
		searching = true; searchFailed = false;
		try {
			const whole = await readTexts<ListedCard>(server, currentUserId, channelId, () => fetchChannel(channelId, path(), { headers: headers() }));
			if (!currentVisit(owner)) return;
			if (whole) filled = tasks = withTexts(tasks, whole);
			searchFailed = !whole;
		} catch {
			searchFailed = currentVisit(owner);
		} finally { searching = false; }
	}
	/** Only the cards that were in the stack: what still waited behind it comes up now. */
	function dismissCards(ids: string[]): void {
		const queue = tracker?.dismiss(ids) ?? [];
		batch = queue.length ? { queue, added: [], transient: false, slam: false } : null;
	}
	let live: RoomWatch | undefined;
	onMount(() => {
		void load();
		ensurePlannerDirectory(); // the people's own colours and pictures
		// Not while a card is open or being saved: the look waits until that is done.
		live = watchRoom({ kind: 'tasks', channelId: () => channelId, busy: () => saving || modalOpen, look: () => load({ quiet: true }) });
		const stopAuth = onAuthSessionCleared((origin) => {
			if (origin !== server) return;
			resetVisit();
			error = $_('spb.sign_in_view');
		});
		return () => { clearTimeout(ahead); live?.stop(); stopAuth(); handleDragEnd(); resetVisit(); };
	});
	$: if (!saving && !modalOpen) live?.settled();
	// Most people open a card next. Once the cards are there, its dialog comes too; if it gets lost, opening one asks again.
	let ahead: ReturnType<typeof setTimeout> | undefined;
	$: if (shown) ahead ??= setTimeout(() => void cardDialog.ask().catch(() => {}), 1500);
	// A card pressed in the Discussion or in Activity, or named by a link, opens here once the board has
	// it. A card that is gone by then says so, and cannot open by surprise later.
	$: if (shown && !saving && !modalOpen && $pendingNav?.kind === 'project_card') {
		const ref = takePendingNav('project_card', channelId);
		if (ref?.kind === 'project_card' && !handleCardClick({ id: ref.taskId })) toast($_('messages.jump.card_gone'));
	}

	// The history loads when the overview or the burndown comes up, however that happens. After that
	// the cards that changed bring it on, and it is read again only when a version in between is missing.
	let historyOnScreen = false;
	let historyTurn = 0;
	$: historyComesUp(overviewVisible || showBurn);
	function historyComesUp(wanted: boolean): void {
		if (wanted && !historyOnScreen && shown) followHistory();
		historyOnScreen = wanted;
	}
	function followHistory(anew = false): void {
		const now = anew || historyError ? null : withNewVersions<BurnRevision>(history, tasks);
		if (now) history = now; else void loadHistory();
	}
	async function loadHistory(): Promise<void> {
		const owner = tracker, turn = ++historyTurn;
		try {
			const response = await fetchChannel(channelId, `${getServerUrl()}/api/projects/${encodeURIComponent(channelId)}/history`, { headers: headers() });
			if (!response.ok) throw new Error($_('spb.history_failed'));
			const read: BurnRevision[] = (await response.json()).history ?? [];
			if (!currentVisit(owner) || turn !== historyTurn) return;
			// A card can have changed while this was on its way.
			history = withNewVersions(read, tasks) ?? read; historyError = '';
		} catch (cause) {
			if (!currentVisit(owner) || turn !== historyTurn) return;
			history = []; historyError = cause instanceof Error ? cause.message : $_('spb.history_failed');
		}
	}
	function openAddModal(column?: TodoStatus): void {
		void loadMembers();
		editing = null;
		newStatus = column;
		modalOpen = true;
		error = '';
	}
	function handleCardClick(todo: Pick<Todo, 'id'>): boolean {
		void loadMembers();
		const task = tasks.find(item => item.taskId === todo.id);
		if (!task) return false;
		editing = task;
		modalOpen = true;
		error = '';
		return true;
	}
	$: if (openTaskId && shown && !modalOpen) { if (!handleCardClick({ id: openTaskId })) showToast($_('drafts.gone'), 'error'); onOpened(); }
	$: if (openNew && shown && !modalOpen) { openAddModal(); onOpened(); }
	function closeCard(): void { modalOpen = false; error = ''; }
	async function write(task: ListedCard | null, send: () => Promise<ProjectCard>): Promise<boolean> {
		const owner = tracker;
		// An earlier poll must not announce our own card before the POST receipt.
		if (!task) requestEpoch++;
		saving = true;
		try {
			const receipt = await send();
			if (!currentVisit(owner)) return false;
			if (!task) owner?.createdHere(receipt.taskId);
			await load();
			return currentVisit(owner);
		} catch (cause) {
			if (!currentVisit(owner)) return false;
			if (cause instanceof WorkflowError && cause.status === 409) {
				await load();
				if (!currentVisit(owner)) return false;
			}
			error = reason(cause, task);
			return false;
		} finally { saving = false; }
	}
	/** After a conflict the newer card is handed to the dialog, which keeps what was typed. */
	function reason(cause: unknown, task: ListedCard | null): string {
		if (cause instanceof ArrivedBefore) return whyNot(cause);
		const current = task && tasks.find(item => item.taskId === task.taskId);
		if (modalOpen && current && cause instanceof WorkflowError && cause.status === 409) editing = current;
		return whyNot(cause, {
			// Still the same version here: the newer one couldn't be read, so nobody knows whose it is.
			changed: current?.revision === task?.revision ? $_('refused.changed_meanwhile')
				: current ? $_('spb.card_changed', { values: { name: getAssigneeName(current.updatedByUserId) } }) : $_('spb.card_removed'),
			notAllowed: $_('spb.no_edit_access')
		});
	}
	type SendCard = Parameters<ComponentProps<typeof import('./ProjectCardDialog.svelte').default>['onsave']>[1];
	/** `task` is the card as the window shows it. The list may know a newer one whose texts aren't here yet, and what was
	 * typed over the older one must not be sent as a change of that. */
	async function save(task: ProjectCard | null, fields: ReturnType<typeof cardFields>, send: SendCard): Promise<void> {
		if (!fields.title || saving) return;
		if (await write(task, () => send(({ operationId, correct, onto }) => task ? changeCard(onto ?? task, fields) : createCard(channelId, operationId, fields, correct)))) modalOpen = false;
	}
	async function archive(task: ProjectCard | null, fields: ReturnType<typeof cardFields>, send: SendCard): Promise<void> {
		if (!task || saving) return;
		if (await write(task, () => send(({ onto }) => changeCard(onto ?? task, fields)))) modalOpen = false;
	}
	function handleDragStart(event: DragEvent, todo: Todo): void {
		draggedId = todo.id;
		event.dataTransfer?.setData('text/plain', todo.id);
		// Marked in the next task: the browser takes the drag image right after this handler.
		if (dragMark) clearTimeout(dragMark);
		dragMark = setTimeout(() => { draggingId = todo.id; }, 0);
	}
	function handleDragEnd(): void {
		if (dragMark) clearTimeout(dragMark);
		dragMark = null; draggedId = ''; draggingId = null; dragOverColumn = null;
	}
	function handleDragOver(event: DragEvent, column: TodoStatus): void { event.preventDefault(); dragOverColumn = column; }
	function handleDragLeave(): void { dragOverColumn = null; }
	async function handleDrop(event: DragEvent, nextStatus: TodoStatus): Promise<void> {
		event.preventDefault();
		const id = event.dataTransfer?.getData('text/plain') || draggedId;
		handleDragEnd();
		await moveTask(id, nextStatus);
	}
	const archiveTask = (id: string) => moveTask(id, 'archived' as TodoStatus);
	async function moveTask(id: string, nextStatus: TodoStatus): Promise<void> {
		const task = tasks.find(item => item.taskId === id);
		if (!task || task.status === nextStatus || saving) return;
		await write(task, () => changeCard(task, { status: nextStatus }));
	}
	async function claimTask(todo: Todo): Promise<void> {
        const task = tasks.find(item => item.taskId === todo.id);
        if (!task || saving) return;
        saving = true;
        try {
            const response = await fetchChannel(channelId, `${path(task.taskId)}/claim`, {method:'POST', headers:headers(), body:JSON.stringify({expectedRevision:task.revision})});
            if (!response.ok) throw new Error(response.status===409?$_('spb.claim_conflict'):$_('spb.claim_failed'));
            error=''; await load();
        } catch (cause) {
            await load({ anew: true });
            // The answer may be all that got lost: then the card is already theirs.
            const now = tasks.find(item => item.taskId === task.taskId);
            if (now?.assigneeUserId !== currentUserId || now?.status !== 'in_progress') error=cause instanceof Error?cause.message:$_('spb.claim_failed');
        }
        finally { saving=false; }
    }
	function claimAllowed(user: number | null, assignee: number | null, status: TodoStatus) {
		return user != null && (assignee == null || assignee === user && status !== 'in_progress') &&
			['ideas', 'todo', 'in_progress'].includes(status);
	}
	function getAssigneeName(id: number | undefined, roster = members): string {
		if (!id) return '';
		const member = roster.find(item => item.id === id);
		return member ? `${member.name}${member.isBot ? $_('spb.bot_suffix') : ''}` : $_('project_schedule.member_id', { values: { id } });
	}
	function faceOf(id: string, cards = tasks, locale = $dateLocale) {
		const task = cards.find(item => item.taskId === id);
		return task ? cardFace(task, {
			blocked: $_('spb.card_blocked'), decision: $_('spb.card_decision'),
			answerBy: (date) => $_('project_map.answer_by', { values: { date } })
		}, locale) : null;
	}
	function readOverview(): boolean {
		// On a phone the overview fills the screen before the first card, so there it opens on request.
		const roomy = typeof window === 'undefined' || window.innerWidth >= 760;
		try { const saved = localStorage.getItem('wabi:projectOverview'); return saved === null ? roomy : saved !== '0'; } catch { return roomy; }
	}
	function toggleOverview(): void {
		if (view !== 'cards') {
			tableOverview = !tableOverview;
			return;
		}
		showOverview = !showOverview;
		try { localStorage.setItem('wabi:projectOverview', showOverview ? '1' : '0'); } catch { /* Session choice still works. */ }
	}
	function toggleBurndown(): void {
		showBurn = !showBurn;
	}
</script>

<div class="board-frame">
<section class="shared-project-board" bind:this={board} tabindex="-1" aria-label={$_('spb.aria_plan')}>
	<LoadLine active={loading || searching} label={$_('spb.loading_board')} class="board-load" />
	<div class="board-tools">
		<Segmented mode="pressed" label={$_('spb.aria_plan')} options={views} bind:value={view} />
		<div class="board-count" title={$_('spb.percent_complete', { values: { p: completionPercent } })}>
			<p class="board-summary" aria-label={$_('spb.board_progress')}>
				<span class="fold"><b>{trackedTasks.length}</b> {$_('spb.on_board')}</span>
				<span class="fold"><b>{workingCount}</b> {$_('spb.sum_working')}</span>
				<span><b>{doneCount}</b><i aria-hidden="true">/{trackedTasks.length}</i> {$_('spb.sum_done')}</span>
				{#if trackedTasks.length}<span class="fold" aria-hidden="true">{completionPercent}%</span>{/if}
			</p>
			{#if trackedTasks.length}
				<div class="board-progress" role="progressbar" aria-label={$_('spb.cards_done')} aria-valuenow={completionPercent} aria-valuemin="0" aria-valuemax="100"><div style:width={`${completionPercent}%`}></div></div>
			{/if}
		</div>
		{#if tasks.length}<Tooltip text={$_('spb.overview')} placement="bottom"><button type="button" class="w-btn w-btn--quiet w-btn--sm board-key board-overview" aria-pressed={overviewVisible} onclick={toggleOverview}><Icon name="map" size={16} /><span>{$_('spb.overview')}</span></button></Tooltip>{/if}
		{#if view !== 'cards'}
			<label class="w-field w-field--chrome board-find">
				<Icon name="search" size={16} />
				<input type="search" placeholder={$_('kan.filter_tasks')} aria-label={$_('kan.filter_tasks')} bind:value={query} />
				<span class:all={rows.length === listed.length} aria-live="polite">{rows.length}/{listed.length}</span>
			</label>
		{/if}
		<div class="board-tools__end">
			{#if scrappedCount || showScrapped}<Tooltip text={$_('project_schedule.set_aside')} placement="bottom"><button type="button" class="w-btn w-btn--quiet w-btn--sm board-key" aria-pressed={showScrapped} onclick={() => showScrapped = !showScrapped}><Icon name="inbox" size={16} /><span class="fold">{$_('project_schedule.set_aside')}</span> <span class="w-count">{scrappedCount}</span></button></Tooltip>{/if}
			<Tooltip text={$_('spb.burn_title')} placement="bottom"><button type="button" class="w-ibtn" aria-pressed={showBurn} aria-label={$_('spb.burn_title')} onclick={toggleBurndown}><Icon name="chart" /></button></Tooltip>
			<Tooltip text={$_('spb.refresh')} placement="bottom"><button type="button" class="w-ibtn" aria-label={$_('spb.refresh')} disabled={loading} onclick={() => void load({ anew: true })}><Icon name="refresh" /></button></Tooltip>
			<button type="button" class="w-btn w-btn--primary board-new" onclick={() => openAddModal('todo')}><Icon name="plus" size={16} /><span>{$_('spb.new_card')}</span></button>
		</div>
	</div>
	{#if visibleTasks.length || (view === 'timeline' && shown)}
		<div class="color-row">
			<ProjectColors items={listed} bind:lens who={nameOf} bar>
				{#if view === 'timeline'}<ProjectWeekNav bind:week />{/if}
			</ProjectColors>
		</div>
	{/if}
	{#if error && !modalOpen}<div class="board-notice"><Notice title={error} onretry={() => void load()} retryLabel={$_('common.retry')} /></div>{/if}
	{#if searchFailed}<div class="board-notice"><Notice title={$_('spb.load_failed')} onretry={() => void bringTexts()} retryLabel={$_('common.retry')} /></div>{/if}
	{#if !loading}
		{#if showBurn}<ProjectBurndown {history} error={historyError} />{/if}
		{#if overviewVisible}<ProjectMap {tasks} history={history as any} me={currentUserId} {nameOf} onOpen={(id) => handleCardClick({ id })} />{/if}
		{#if view !== 'cards'}
			<Later part={table}>{#snippet children(ProjectTable)}
			<ProjectTable {rows} {query} {week} all={visibleTasks} {lens}
				timeline={view === 'timeline'} who={nameOf}
				open={(id) => handleCardClick({ id })} claim={(card) => void claimTask(toTodo(card))}
				canClaim={(card) => claimAllowed(currentUserId, card.assigneeUserId, card.status)}
				cardMenu={(card) => cardThing(card, {
					open: () => handleCardClick({ id: card.taskId }),
					claim: !saving && claimAllowed(currentUserId, card.assigneeUserId, card.status) && { label: $_(card.assigneeUserId ? 'spb.start_working' : 'spb.claim_task'), run: () => claimTask(toTodo(card)) },
					move: saving ? undefined : moveTo(columns, card.status, (status) => moveTask(card.taskId, status)),
					archive: saving ? undefined : () => archiveTask(card.taskId)
				})}
				{saving} {searching} />
			{/snippet}</Later>
		{:else}
		<div class="board-lanes">
			<KanbanBoardColumns layout="grid" {channelId}
				colorOf={(todo) => ink(lens.mode, groupKey({ ...todo, assigneeUserId: todo.assignedTo ? Number(todo.assignedTo) : null }, lens.mode))} columns={visibleColumns} {sortedTodosByColumn} {dragOverColumn} {draggingId}
				addLabel={$_('spb.add_card')}
				formatEstimateHours={hoursOf}
				estimateTitle={$_('spb.burn_note')} peopleFoot getFace={faceFor}
				getAssigneeColor={assigneeColor}
				getAssigneeAvatarUrl={assigneePicture}
				getAssigneeName={nameOf} {claimTask} isReadOnly={saving}
				canClaim={(todo) => claimAllowed(currentUserId, todo.assignedTo ? Number(todo.assignedTo) : null, todo.status)}
				getClaimLabel={claimLabel}
				getWorkingLabel={workingLabel}
				getProjectColor={() => ''} getProjectName={() => ''}
				{openAddModal} {handleDragOver} {handleDragLeave} {handleDrop} {handleDragStart} {handleDragEnd} {handleCardClick}
				textOf={(todo) => { const task = tasks.find((item) => item.taskId === todo.id); return task ? cardText(task) : todo.title; }}
				cardKind="card" removeCard={(todo) => archiving(todo.title, () => archiveTask(todo.id))}
				moveTodo={(todo, status) => moveTask(todo.id, status)} />
		</div>
		{/if}
	{/if}
</section>
{#key tracker}
	<NewCardStack {batch} tasks={visibleTasks} {columns}
		creatorName={(id) => getAssigneeName(id, members)}
		onOpen={(id) => handleCardClick({ id })}
		onExit={() => board.focus({ preventScroll: true })}
		onDismiss={dismissCards} />
{/key}
</div>

{#snippet dialogWaits(again: (() => void) | undefined)}
	<BaseModal isOpen onClose={closeCard} size="lg" padded title={editing ? $_('spb.edit_card') : $_('spb.new_card')} panelClass="project-card-dialog">
		{#if again}<Notice title={$_('project_calendar.open_failed')} onretry={again} retryLabel={$_('common.retry')} />
		{:else}<LoadLine label={$_('common.loading')} />{/if}
	</BaseModal>
{/snippet}
{#if modalOpen}
	{#key editing?.taskId}
		<WholeCard card={editing} onclose={closeCard}>
			{#snippet children(card)}
			<Later part={cardDialog} waiting={dialogWaits}>{#snippet children(ProjectCardDialog)}
			<ProjectCardDialog {channelId} {card} status={newStatus} cards={tasks} {members} {columns} {saving} {error} onsave={(fields, send) => void save(card, fields, send)} onarchive={(fields, send) => void archive(card, fields, send)} onclose={closeCard} />
			{/snippet}</Later>
			{/snippet}
		</WholeCard>
	{/key}
{/if}

<style>
	/* One page that scrolls: the tools row stays, the overview and the lanes move under it. */
	.board-frame { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
	.shared-project-board { position: relative; flex: 1 1 auto; display: flex; flex-direction: column; min-width: 0; min-height: 0; overflow: hidden auto; background: var(--w-bg); color: var(--w-text); }
	.color-row { padding-inline: var(--w-gutter); }
	.shared-project-board:focus { outline: none; }
	.shared-project-board > :global(*) { flex-shrink: 0; }
	.shared-project-board > :global(.board-load) { position: absolute; inset: 0 0 auto; }
	.board-tools { position: sticky; top: 0; z-index: 2; display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; box-sizing: border-box; padding: 8px var(--w-gutter); background: var(--w-bg); }
	.board-tools > :global(.w-seg > button) { padding-inline: 9px; }
	.board-count { display: grid; gap: 4px; margin-inline: 4px; }
	.board-summary { display: flex; gap: 10px; margin: 0; color: var(--w-mute); font: var(--w-t-mono); font-variant-numeric: tabular-nums; white-space: nowrap; }
	.board-summary b { color: var(--w-text); font-weight: 500; }
	.board-summary i { display: none; font-style: normal; }
	.board-progress { height: 2px; overflow: hidden; background: var(--w-line-strong); }
	.board-progress > div { height: 100%; background: var(--w-ok); transition: width var(--w-dur-1) var(--w-ease); }
	.board-find { flex: 1 1 110px; width: auto; max-width: 310px; height: 32px; }
	.board-find input { min-width: 0; }
	.board-find span { color: var(--w-mute); font: var(--w-t-mono); }
	/* Nothing filtered away: the number says nothing yet, and the field needs the room. */
	.board-find .all { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
	.board-tools__end { display: flex; flex: none; align-items: center; gap: 2px; margin-inline-start: auto; }
	.board-key { height: 32px; padding-inline: 8px; }
	.board-key[aria-pressed='true'] { background: var(--w-raise); color: var(--w-text); }
	.board-new { margin-inline-start: 6px; }
	/* Next to a panel there is no room for every word: the icons stay, their names go to the tooltip and to
	   screen readers, and the count says it in one: 6/24 done. */
	@container stage (max-width: 1079.98px) {
		.fold { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
		.board-summary i { display: inline; }
		.board-key { min-width: 32px; padding: 0 7px; }
	}
	@container stage (min-width: 600px) and (max-width: 1079.98px) {
		.board-overview span { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
	}
	@container stage (max-width: 599.98px) { .board-overview :global(svg) { display: none; } }
	@container stage (max-width: 739.98px) {
		.board-new { width: 32px; padding: 0; }
		.board-new span { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
	}
	@media (pointer: coarse) {
		.board-key, .board-find { height: 44px; }
		.board-key, .board-new { min-width: 44px; }
	}
	.board-notice { padding: 0 var(--w-gutter) 12px; }
	/* Lanes keep their own height here: the page scrolls, not each lane. */
	.board-lanes { position: relative; flex: 1 0 auto; min-width: 0; overflow-x: auto; }
	.board-lanes :global(.kanban-board) { height: auto; min-height: 100%; }
	.board-lanes :global(.kanban-column) { max-height: none; }
	.board-lanes :global(.column-cards) { overflow: visible; }
</style>
