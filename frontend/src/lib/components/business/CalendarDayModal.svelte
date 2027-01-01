<script lang="ts">
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
	import { _ } from '$lib/i18n';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { selectedDate } from '$lib/business/store';
	import type { CalendarEvent, Todo } from '$lib/business/types';
	import { isProjectTask } from '$lib/business/projectCalendar';
	import { thing, type Thing } from '$lib/context-menu/thing';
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
	export let menu: Thing | null = null;
	export let eventThing: (event: CalendarEvent) => Thing;
	export let lineThing: (task: Todo) => Thing;

	function taskAssigneeId(todo: Todo): number | undefined {
		return parseAssigneeId(todo.assignedTo) ?? undefined;
	}
</script>

<BaseModal isOpen {menu} onClose={closeModal} size="md" closeLabel={$_('common.close')} title={new Date($selectedDate).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}>
	<!-- The frame is the app's own, over the phone's bar; `.planner` brings the words and fields their looks. -->
	<div class="planner-dialog planner"><div class="modal modal--framed day-detail-modal">
		<div class="day-detail-content">
			{#if selectedDayEvents.length > 0}
				<div class="detail-section">
					<h4>{$_('day_modal.events')}</h4>
					<ul class="event-list">
						{#each selectedDayEvents as event}
							<li use:thing={eventThing(event)}>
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
							<li use:thing={lineThing(task)}>
								<button class="event-detail-item task-item" on:click={() => toggleTaskComplete(task)}>
									<div class="event-color" style="background-color: {getPriorityColor(task.priority)}"></div>
									<div class="event-details">
										<span class="event-title">{task.title}</span>
										<div class="event-meta">
											<span class="event-time priority-{task.priority}">{task.priority}</span>
											{#if isProjectTask(task)}<span class="event-time">{task.projectName}</span>
											{:else if task.assignedTo && taskAssigneeId(task)}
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
	</div></div>
</BaseModal>
