<script lang="ts">
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
	import { _ } from '$lib/i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { selectedDate } from '$lib/business/store';
	import type { CalendarEvent, Todo } from '$lib/business/types';
	import PlannerAvatar from './PlannerAvatar.svelte';
	import {
		plannerUserById,
		getPlannerUserName,
		getPlannerUserColor,
		getPlannerUserAvatarUrl,
		parseAssigneeId
	} from '$lib/business/plannerUsers';

	export let selectedDayEvents: CalendarEvent[] = [];
	export let modalDayTasks: Todo[] = [];
	export let isReadOnly = false;
	export let formatTime: (timestamp: number) => string;
	export let getPriorityColor: (priority: string) => string;
	export let openEditModal: (event: CalendarEvent) => void;
	export let toggleTaskComplete: (todo: Todo) => void;
	export let closeModal: () => void;
	export let openAddModal: (date?: Date) => void;

	function taskAssigneeId(todo: Todo): number | undefined {
		return parseAssigneeId(todo.assignedTo) ?? undefined;
	}
</script>

<div
	class="modal-overlay"
	role="button"
	tabindex="0"
	on:click={closeModal}
	on:keydown={(event) => {
		const tag = (event.target as HTMLElement).tagName;
		if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
		if (event.key === 'Enter' || event.key === ' ') {
			event.preventDefault();
			closeModal();
		}
	}}
>
	<div
		class="modal day-detail-modal"
		role="button"
		tabindex="0"
		on:click|stopPropagation
		on:keydown|stopPropagation={(event) => {
			const tag = (event.target as HTMLElement).tagName;
			if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
			if (event.key === 'Enter' || event.key === ' ') {
				event.preventDefault();
			}
		}}
	>
		<div class="modal-header">
			<h2>{new Date($selectedDate).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}</h2>
			<button type="button" class="w-ibtn" aria-label={$_('common.close')} title={$_('common.close')} on:click={closeModal}><Icon name="x" /></button>
		</div>
		<div class="day-detail-content">
			{#if selectedDayEvents.length > 0}
				<div class="detail-section">
					<h4>{$_('day_modal.events')}</h4>
					<ul class="event-list">
						{#each selectedDayEvents as event}
							<li>
								<button class="event-detail-item" on:click={() => openEditModal(event)}>
									<div class="event-color" style="background-color: {event.color || 'var(--w-mute)'}"></div>
									<div class="event-details">
										<span class="event-title">{event.title}</span>
										<div class="event-meta">
											{#if event.allDay}
												<span class="event-time">{$_('day_modal.all_day')}</span>
											{:else}
												<span class="event-time">{formatTime(event.startDate)}</span>
											{/if}
											{#if (event.signatures?.length ?? 0) > 0}
												<span class="signature" title={$_('day_modal.signed_off', { values: { names: event.signatures!.map((s) => s.name).join(', ') } })}>
													<Icon name="pencil" size={12} /> {event.signatures!.map((s) => s.name).join(', ')}
												</span>
											{:else if event.signedBy}
												<span class="signature" title={$_('day_modal.signed_by', { values: { name: event.signedBy } })}>
													<Icon name="pencil" size={12} /> {event.signedBy}
												</span>
											{/if}
										</div>
									</div>
								</button>
							</li>
						{/each}
					</ul>
				</div>
			{/if}

			{#if modalDayTasks.length > 0}
				<div class="detail-section">
					<h4>{$_('day_modal.tasks_due')}</h4>
					<ul class="event-list">
						{#each modalDayTasks as task}
							<li>
								<button class="event-detail-item task-item" on:click={() => toggleTaskComplete(task)}>
									<div class="event-color" style="background-color: {getPriorityColor(task.priority)}"></div>
									<div class="event-details">
										<span class="event-title">{task.title}</span>
										<div class="event-meta">
											<span class="event-time priority-{task.priority}">{task.priority}</span>
											{#if task.assignedTo && taskAssigneeId(task)}
												<span class="task-assignee" title={$_('day_modal.assigned_to', { values: { name: getPlannerUserName($plannerUserById, taskAssigneeId(task)) } })}>
													<PlannerAvatar
														name={getPlannerUserName($plannerUserById, taskAssigneeId(task))}
														color={getPlannerUserColor($plannerUserById, taskAssigneeId(task))}
														src={shownUrl(getPlannerUserAvatarUrl($plannerUserById, taskAssigneeId(task)))}
														size="xs"
													/>
													<span class="assignee-inline-name">{getPlannerUserName($plannerUserById, taskAssigneeId(task))}</span>
												</span>
											{/if}
										</div>
									</div>
								</button>
							</li>
						{/each}
					</ul>
				</div>
			{/if}

			{#if selectedDayEvents.length === 0 && modalDayTasks.length === 0}
				<p class="empty-message">{$_('day_modal.no_items')}</p>
			{/if}

			<button class="add-event-btn" on:click={() => { closeModal(); openAddModal(new Date($selectedDate)); }} disabled={isReadOnly} title={isReadOnly ? $_('sprint_modal.read_only_mode') : $_('day_modal.add_event_day')}>
				<Icon name="plus" size={14} />{$_('day_modal.add_event')}
			</button>
		</div>
	</div>
</div>
