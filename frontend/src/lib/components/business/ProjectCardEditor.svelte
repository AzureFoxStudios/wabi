<!--
	A shared project card opened from outside the board: the project's Calendar and My Planner. It is
	the board's own dialog; this wrapper reads the card and saves it.

	  <ProjectCardEditor {channelId} taskId={id} onclose={…} onsaved={…} />
	  <ProjectCardEditor {channelId} taskId={null} dueDate="2026-09-23" … />   (a new card)
-->
<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import { createCard, changeCard, fetchCards } from '$lib/business/projectCardApi';
	import { projectColumns } from '$lib/business/projectColumns';
	import { fetchMembers, WorkflowError } from '$lib/business/projectWorkflow';
	import type { cardFields, ProjectCard, ProjectMember } from '$lib/business/sharedCards';
	import { showToast } from '$lib/toast';
	import ProjectCardDialog from './ProjectCardDialog.svelte';

	interface Props {
		channelId: string;
		/** The card to open, or null for a new one. */
		taskId: string | null;
		dueDate?: string;
		/** What the host has already read, so that the card opens at once. */
		cards?: ProjectCard[];
		members?: ProjectMember[];
		onclose: () => void;
		onsaved?: (card: ProjectCard) => void;
	}
	let { channelId, taskId, dueDate = '', cards: given = [], members: known = [], onclose, onsaved }: Props = $props();

	const columns = $derived(projectColumns($_));
	const operationId = crypto.randomUUID();
	let cards = $state.raw(untrack(() => given));
	let members = $state.raw(untrack(() => known));
	const card = $derived(taskId ? cards.find((item) => item.taskId === taskId) ?? null : null);
	let saving = $state(false);
	let error = $state('');

	onMount(() => {
		void fetchMembers(channelId).then((list) => (members = list)).catch(() => { /* The names the host knew stay. */ });
		if (card) return;
		// A new card needs the others only to link to them.
		void fetchCards(channelId).then((list) => {
			cards = list;
			if (taskId && !card) throw new Error('gone');
		}).catch(() => {
			if (!taskId) return;
			showToast($_('project_calendar.open_failed'), 'error');
			onclose();
		});
	});

	async function save(fields: ReturnType<typeof cardFields>): Promise<void> {
		if (saving || !fields.title) return;
		saving = true;
		error = '';
		try {
			const saved = card ? await changeCard(card, fields) : await createCard(channelId, operationId, fields);
			onsaved?.(saved);
			onclose();
		} catch (cause) {
			error = await reason(cause);
		} finally {
			saving = false;
		}
	}
	/** What went wrong, in words. After a conflict the newer card is handed to the dialog, which keeps what was typed. */
	async function reason(cause: unknown): Promise<string> {
		const status = cause instanceof WorkflowError ? cause.status : 0;
		if (status === 409) {
			cards = await fetchCards(channelId, true).catch(() => cards);
			return card
				? $_('spb.card_changed', { values: { name: members.find((member) => member.id === card.updatedByUserId)?.name ?? $_('project_schedule.member_id', { values: { id: card.updatedByUserId } }) } })
				: $_('spb.card_removed');
		}
		if (status === 403) return $_('spb.no_edit_access');
		return status ? $_('spb.save_failed_status', { values: { status } }) : $_('spb.save_failed');
	}
</script>

{#if card || !taskId}
	<ProjectCardDialog {card} {dueDate} {cards} {members} {columns} {saving} {error} onsave={(fields) => void save(fields)} onarchive={(fields) => void save(fields)} {onclose} />
{/if}
