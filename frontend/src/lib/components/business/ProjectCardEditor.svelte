<!--
	A shared project card opened from outside the board: the project's Calendar and My Planner. It is
	the board's own dialog; this wrapper reads the card and saves it.

	  <ProjectCardEditor {channelId} taskId={id} onclose={…} onsaved={…} />
	  <ProjectCardEditor {channelId} taskId={null} dueDate="2026-09-23" … />   (a new card)
-->
<script lang="ts">
	import { onMount, untrack, type ComponentProps } from 'svelte';
	import { _ } from '$lib/i18n';
	import { createCard, changeCard, fetchCards } from '$lib/business/projectCardApi';
	import { projectColumns } from '$lib/business/projectColumns';
	import { ArrivedBefore, whyNot } from '$lib/business/projectRefusal';
	import { fetchMembers, WorkflowError } from '$lib/business/projectWorkflow';
	import type { cardFields, ListedCard, ProjectCard, ProjectMember } from '$lib/business/sharedCards';
	import { showToast } from '$lib/toast';
	import ProjectCardDialog from './ProjectCardDialog.svelte';
	import WholeCard from './WholeCard.svelte';

	interface Props {
		channelId: string;
		/** The card to open, or null for a new one. */
		taskId: string | null;
		dueDate?: string;
		/** What the host has already read, so that the card opens at once. */
		cards?: ListedCard[];
		members?: ProjectMember[];
		onclose: () => void;
		onsaved?: (card: ProjectCard) => void;
	}
	let { channelId, taskId, dueDate = '', cards: given = [], members: known = [], onclose, onsaved }: Props = $props();

	const columns = $derived(projectColumns($_));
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

	/** `task` is the card as the window shows it: the list may know a newer one whose texts aren't here yet. */
	async function save(task: ProjectCard | null, fields: ReturnType<typeof cardFields>, send: Parameters<ComponentProps<typeof ProjectCardDialog>['onsave']>[1]): Promise<void> {
		if (saving || !fields.title) return;
		saving = true;
		error = '';
		try {
			const saved = await send(({ operationId, correct, onto }) => (task ? changeCard(onto ?? task, fields) : createCard(channelId, operationId, fields, correct)));
			onsaved?.(saved);
			onclose();
		} catch (cause) {
			error = await reason(cause, task?.revision);
		} finally {
			saving = false;
		}
	}
	/** What went wrong, in words. After a conflict the newer card is handed to the dialog, which keeps what was typed. */
	async function reason(cause: unknown, before: number | undefined): Promise<string> {
		const status = cause instanceof WorkflowError ? cause.status : 0;
		if (cause instanceof ArrivedBefore) return whyNot(cause);
		if (status === 409) {
			// `changeCard` has just asked for all cards anew.
			cards = await fetchCards(channelId).catch(() => cards);
			// Still the same version here: the newer one couldn't be read, so nobody knows whose it is.
			if (card?.revision === before) return $_('refused.changed_meanwhile');
			return card
				? $_('spb.card_changed', { values: { name: members.find((member) => member.id === card.updatedByUserId)?.name ?? $_('project_schedule.member_id', { values: { id: card.updatedByUserId } }) } })
				: $_('spb.card_removed');
		}
		return whyNot(cause, { notAllowed: $_('spb.no_edit_access') });
	}
</script>

{#if card || !taskId}
	<WholeCard {card} {onclose}>
		{#snippet children(card)}
			<ProjectCardDialog {channelId} {card} {dueDate} {cards} {members} {columns} {saving} {error} onsave={(fields, send) => void save(card, fields, send)} onarchive={(fields, send) => void save(card, fields, send)} {onclose} />
		{/snippet}
	</WholeCard>
{/if}
