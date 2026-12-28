<!--
	One shared project card, opened to read or change (design contract §7.13). The form keeps its
	own draft: when someone else changes the card mid-edit the host hands over the newer revision
	and the draft stays as typed. Closing with unsaved edits asks first.
-->
<script lang="ts">
	import { tick, untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import { confirmAction } from '$lib/confirm';
	import type { KanbanColumn, TodoStatus } from '$lib/business/types';
	import { laneLabel } from '$lib/business/plannerBoard';
	import { cardDraft, cardFields, cardHandoff, draftChanged, mergeCardDraft, type CardPriority, type ProjectCard, type ProjectMember } from '$lib/business/sharedCards';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import Select from '$lib/components/ui/Select.svelte';
	import Switch from '$lib/components/ui/Switch.svelte';

	interface Props {
		/** The card being edited (its newest revision), or null for a new one. */
		card: ProjectCard | null;
		/** Lane of a new card. */
		status?: TodoStatus;
		cards: ProjectCard[];
		members: ProjectMember[];
		columns: KanbanColumn[];
		saving?: boolean;
		error?: string;
		onsave: (fields: ReturnType<typeof cardFields>) => void;
		onarchive: (fields: ReturnType<typeof cardFields>) => void;
		onclose: () => void;
	}
	let { card, status = 'todo', cards, members, columns, saving = false, error = '', onsave, onarchive, onclose }: Props = $props();

	let opened = untrack(() => cardDraft(card, status));
	const draft = $state(untrack(() => structuredClone(opened)));
	let seenRevision = untrack(() => card?.revision);
	/** Text both people wrote while the card was open: this person's is in the form, theirs is told. */
	let both = $state<{ label: string; theirs: string }[]>([]);
	$effect(() => {
		if (!card || card.revision === seenRevision) return;
		seenRevision = card.revision;
		const theirs = cardDraft(card);
		untrack(() => {
			const merged = mergeCardDraft(opened, $state.snapshot(draft) as typeof opened, theirs);
			Object.assign(draft, structuredClone(merged.draft));
			both = merged.both.flatMap((key) => {
				if (key === 'title') return [{ label: $_('kanban_task.title'), theirs: theirs.title }];
				if (key === 'description') return [{ label: $_('kanban_task.description'), theirs: theirs.description }];
				if (key === 'notes') return [{ label: $_('places.notes'), theirs: theirs.notes }];
				if (key === 'status') return [{ label: $_('kanban_task.status'), theirs: stateName(theirs.status) }];
				if (key === 'assigneeUserId') return [{ label: $_('kanban_task.assignee'), theirs: memberName(Number(theirs.assigneeUserId) || null) }];
				if (key === 'checklist') return [{ label: $_('office.editor.block_checklist'), theirs: theirs.checklist.map((item) => item.title).join(' · ') }];
				return [];
			});
			opened = theirs;
		});
	});
	/** The form is longer than the window: what went wrong with Save is brought to the reader. */
	const reveal = (node: HTMLElement) => node.scrollIntoView({ block: 'nearest' });
	let handoff = $derived(card ? cardHandoff(card, cards, members) : '');
	let preview = $state<HTMLTextAreaElement>();
	let copying = $state(false);
	let copied = $state('');
	let failed = $state(false);

	async function copyHandoff() {
		const text = handoff;
		if (!text || copying) return;
		copying = true;
		failed = false;
		copied = '';
		try {
			await navigator.clipboard.writeText(text);
			copied = text;
		} catch {
			failed = true;
			await tick();
			preview?.focus();
			preview?.select();
		} finally {
			copying = false;
		}
	}

	let linkSearch = $state('');
	let inspected = $state('');

	const missingTitle = $derived(!draft.title.trim());
	const cardName = (id: string) => cards.find((item) => item.taskId === id);
	const stateName = (value: string) => {
		const column = columns.find((item) => item.id === value);
		return column ? laneLabel(column) : value.replaceAll('_', ' ');
	};
	const memberName = (id: number | null | undefined) => members.find((member) => member.id === id)?.name ?? $_('kan.opt_unassigned');
	const candidates = $derived.by(() => {
		const query = linkSearch.trim().toLowerCase();
		return cards.filter((item) => item.taskId !== card?.taskId && !item.isArchived && !draft.relatedTaskIds.includes(item.taskId) && `${item.title} ${item.taskId}`.toLowerCase().includes(query));
	});

	const statusOptions = $derived(columns.map((column) => ({ value: column.id, label: laneLabel(column) })));
	const priorityOptions = $derived((['low', 'medium', 'high', 'urgent'] as const).map((value) => ({ value, label: $_(`kan.pri_${value}`) })));
	const assigneeOptions = $derived([
		{ value: '', label: $_('kan.opt_unassigned') },
		...members.map((member) => ({ value: String(member.id), label: `${member.name}${member.isBot ? $_('spb.bot_suffix') : ''}` })),
		// Someone who has left the project keeps their name on the card until it is changed.
		...(draft.assigneeUserId && !members.some((member) => String(member.id) === draft.assigneeUserId)
			? [{ value: draft.assigneeUserId, label: $_('project_schedule.member_id', { values: { id: draft.assigneeUserId } }) }]
			: [])
	]);

	async function close(): Promise<void> {
		if (saving) return;
		if (draftChanged($state.snapshot(draft), opened)) {
			const discard = await confirmAction({ title: $_('spb.discard_title'), body: $_('spb.discard_body'), confirm: $_('common.discard'), danger: true });
			if (!discard) return;
		}
		onclose();
	}
	async function archive(): Promise<void> {
		// Nothing in the app brings an archived card back.
		if (await confirmAction({ title: $_('spb.archive_title', { values: { title: draft.title } }), body: $_('spb.archive_body'), confirm: $_('spb.archive'), danger: true })) onarchive(fields('archived'));
	}
	const fields = (next?: TodoStatus) => cardFields($state.snapshot(draft), next, card);
</script>

<BaseModal isOpen onClose={() => void close()} size="md" padded title={card ? $_('spb.edit_card') : $_('spb.new_card')} initialFocus="#card-title" panelClass="project-card-dialog">
	<form id="project-card-form" class="card-form" aria-label={card ? $_('spb.edit_card_aria') : $_('spb.create_card_aria')} onsubmit={(event) => { event.preventDefault(); if (!missingTitle && !saving) onsave(fields()); }}>
		<div class="field">
			<label class="w-label" for="card-title">{$_('kanban_task.title')}</label>
			<input id="card-title" class="w-field" bind:value={draft.title} maxlength="200" required />
		</div>
		<div class="field">
			<label class="w-label" for="card-description">{$_('kanban_task.description')}</label>
			<textarea id="card-description" class="w-field" bind:value={draft.description} maxlength="16000" rows="4"></textarea>
		</div>

		<div class="pair">
			<div class="field">
				<span class="w-label">{$_('kanban_task.status')}</span>
				<Select class="card-select" ariaLabel={$_('kanban_task.status')} heading={$_('kanban_task.status')} options={statusOptions} value={draft.status} onchange={(value) => (draft.status = value as TodoStatus)} />
			</div>
			<div class="field">
				<span class="w-label">{$_('kanban_task.priority')}</span>
				<Select class="card-select" ariaLabel={$_('kanban_task.priority')} heading={$_('kanban_task.priority')} options={priorityOptions} value={draft.priority} onchange={(value) => (draft.priority = value as CardPriority)} />
			</div>
			<div class="field">
				<span class="w-label">{$_('kanban_task.assignee')}</span>
				<Select class="card-select" ariaLabel={$_('kanban_task.assignee')} heading={$_('kanban_task.assignee')} options={assigneeOptions} value={draft.assigneeUserId} onchange={(value) => (draft.assigneeUserId = value)} />
				<span class="w-field-hint">{$_('spb.assignee_hint')}</span>
			</div>
			<div class="field">
				<label class="w-label" for="card-due">{$_('kanban_task.due_date')}</label>
				<input id="card-due" class="w-field" type="date" bind:value={draft.dueDate} />
			</div>
		</div>

		<div class="field">
			<label class="w-label" for="card-blocked">{$_('spb.blocked')}</label>
			<input id="card-blocked" class="w-field" maxlength="300" bind:value={draft.blockedReason} placeholder={$_('spb.blocked_ph')} />
		</div>

		<section class="part">
			<div class="w-srow decision">
				<div class="w-srow__text">
					<span class="w-srow__label" id="card-decision">{$_('project_map.needs_call')}</span>
					<span class="w-srow__hint" id="card-decision-hint">{$_('spb.waiting_decision')}</span>
				</div>
				<Switch bind:checked={draft.needsDecision} labelledby="card-decision" describedby="card-decision-hint" />
			</div>
			{#if draft.needsDecision}
				<div class="field">
					<label class="w-label" for="card-question">{$_('spb.the_question')}</label>
					<input id="card-question" class="w-field" maxlength="300" bind:value={draft.decisionQuestion} placeholder={$_('spb.question_ph')} />
				</div>
				<div class="pair">
					<div class="field">
						<label class="w-label" for="card-fallback">{$_('spb.if_nobody')}</label>
						<input id="card-fallback" class="w-field" maxlength="300" bind:value={draft.decisionFallback} placeholder={$_('spb.fallback_ph')} />
					</div>
					<div class="field">
						<label class="w-label" for="card-answer-by">{$_('spb.answer_by')}</label>
						<input id="card-answer-by" class="w-field" type="date" bind:value={draft.decisionDeadline} />
					</div>
				</div>
			{/if}
		</section>

		<section class="part" aria-labelledby="card-checklist">
			<header><h3 class="w-label" id="card-checklist">{$_('office.editor.block_checklist')}</h3><p>{$_('spb.checklist_help')}</p></header>
			{#each draft.checklist as item, index (item.id)}
				<div class="step">
					<input class="w-check" type="checkbox" bind:checked={item.done} aria-label={$_('spb.complete_item', { values: { n: index + 1 } })} />
					<input class="w-field w-field--chrome" class:is-done={item.done} bind:value={item.title} maxlength="500" aria-label={$_('spb.checklist_item', { values: { n: index + 1 } })} required />
					<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('spb.remove_item', { values: { n: index + 1 } })} onclick={() => (draft.checklist = draft.checklist.filter((other) => other.id !== item.id))}><Icon name="x" size={14} /></button>
				</div>
			{/each}
			<button type="button" class="w-btn w-btn--quiet w-btn--sm add" disabled={draft.checklist.length >= 100} onclick={() => draft.checklist.push({ id: crypto.randomUUID(), title: '', done: false })}><Icon name="plus" size={14} />{$_('spb.add_step')}</button>
		</section>

		<section class="part">
			<div class="field">
				<label class="w-label" for="card-notes">{$_('places.notes')}</label>
				<textarea id="card-notes" class="w-field" bind:value={draft.notes} maxlength="16000" rows="3" placeholder={$_('spb.notes_ph')}></textarea>
			</div>
			<div class="field field--hours">
				<label class="w-label" for="card-estimate">{$_('spb.estimate_label')}</label>
				<input id="card-estimate" class="w-field" type="number" min="0" max="10000" step="0.25" inputmode="decimal" bind:value={draft.estimateHours} placeholder={$_('spb.estimate_ph')} aria-describedby="card-estimate-hint" />
			</div>
			<p class="help" id="card-estimate-hint">{$_('spb.estimate_help')}</p>
		</section>

		<section class="part" aria-labelledby="card-linked">
			<header><h3 class="w-label" id="card-linked">{$_('spb.linked')}</h3><p>{$_('spb.linked_help')}</p></header>
			{#each draft.relatedTaskIds as id (id)}
				{@const target = cardName(id)}
				<div class="linked">
					<button type="button" class="linked__open" aria-expanded={inspected === id} onclick={() => (inspected = inspected === id ? '' : id)}>
						<span>{target?.title || $_('spb.unavailable_card')}</span>{#if target}<small>{stateName(target.status)}</small>{/if}
					</button>
					<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('spb.unlink', { values: { name: target?.title || id } })} onclick={() => (draft.relatedTaskIds = draft.relatedTaskIds.filter((value) => value !== id))}><Icon name="x" size={14} /></button>
				</div>
				{#if inspected === id && target}
					<div class="preview">
						<p>{target.description || $_('spb.no_description')}</p>
						{#if target.notes}<p>{target.notes}</p>{/if}
						<small>{$_('kan.kick_assignee')}: {memberName(target.assigneeUserId)}</small>
					</div>
				{/if}
			{/each}
			<div class="field">
				<label class="w-label" for="card-find">{$_('spb.find_cards')}</label>
				<div class="w-field w-field--chrome find"><Icon name="search" size={16} /><input id="card-find" bind:value={linkSearch} placeholder={$_('spb.find_ph')} /></div>
			</div>
			<ul class="options">
				{#each candidates as item (item.taskId)}
					<li><button type="button" onclick={() => (draft.relatedTaskIds = [...draft.relatedTaskIds, item.taskId])}><Icon name="plus" size={14} /><span>{item.title}</span><small>{stateName(item.status)} · {memberName(item.assigneeUserId)}</small></button></li>
				{:else}<li class="none">{$_('spb.no_match_cards')}</li>{/each}
			</ul>
			<p class="help">{$_('spb.link_help')}</p>
		</section>

		{#if card}
			<section class="part">
				<p id="handoff-sharing" class="help">{$_('spb.saved_only')}</p>
				<details open={failed}>
					<summary>{$_('spb.preview_handoff')}</summary>
					<textarea bind:this={preview} class="w-field" aria-label={$_('spb.preview_handoff')} rows="8" readonly value={handoff}></textarea>
				</details>
				<div class="handoff">
					<button type="button" class="w-btn" aria-describedby="handoff-sharing" onclick={copyHandoff} disabled={copying}>
						<Icon name="copy" size={16} />{$_('spb.copy_handoff')}
					</button>
					<span role="status" class="help">{failed ? $_('spb.handoff_failed') : copied === handoff ? $_('spb.handoff_copied') : ''}</span>
				</div>
			</section>
		{/if}

		{#if error}
			<div use:reveal>
				<Notice title={error} />
				{#if both.length}
					<p class="help">{$_('spb.both_changed')}</p>
					<dl class="theirs">{#each both as field (field.label)}<dt>{field.label}</dt><dd>{field.theirs || '–'}</dd>{/each}</dl>
				{/if}
			</div>
		{/if}
	</form>

	<footer class="w-dialog__foot w-dialog__foot--rule" slot="footer">
		{#if card}<button type="button" class="w-btn w-btn--danger archive" onclick={() => void archive()} disabled={saving}>{$_('spb.archive')}</button>{/if}
		<button type="button" class="w-btn w-btn--quiet" onclick={() => void close()} disabled={saving}>{$_('common.cancel')}</button>
		<button type="submit" form="project-card-form" class="w-btn w-btn--primary" aria-busy={saving} disabled={saving || missingTitle}>{$_('spb.save_card')}</button>
	</footer>
</BaseModal>

<style>
	.card-form { display: flex; flex-direction: column; gap: 16px; padding: 4px 0 8px; }
	.field { display: flex; flex-direction: column; min-width: 0; }
	.field--hours { max-width: calc(50% - 6px); }
	.pair { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 16px 12px; }
	textarea.w-field { font: var(--w-t-ui); }
	:global(.project-card-dialog .card-select) { width: 100%; height: 38px; justify-content: space-between; border-color: var(--w-line-strong); }
	input[type='date'].w-field { color-scheme: light dark; }
	:global(:root[data-mode='light']) input[type='date'].w-field { color-scheme: light; }
	:global(:root[data-mode='dark']) input[type='date'].w-field { color-scheme: dark; }

	/* The parts of a card are separated by a hairline and space, never boxed. */
	.part { display: flex; flex-direction: column; gap: 10px; padding-top: 16px; border-top: var(--w-bw) solid var(--w-line); }
	.part header h3 { margin: 0; }
	.part header p, .help { margin: 0; color: var(--w-mute); font: var(--w-t-small); }
	.theirs { margin: 6px 0 0; font: var(--w-t-small); }
	.theirs dt { color: var(--w-mute); }
	.theirs dd { margin: 0 0 8px; color: var(--w-text); white-space: pre-wrap; overflow-wrap: anywhere; }
	.decision { min-height: 0; padding: 0; border: 0; }

	.handoff { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
	.handoff button, .part summary { min-height: 44px; }
	.part summary { padding-block: 10px; cursor: pointer; }

	.step { display: grid; grid-template-columns: 16px minmax(0, 1fr) auto; align-items: center; gap: 10px; }
	.step .is-done { color: var(--w-mute); }
	.add { align-self: flex-start; margin-inline-start: -10px; }

	.linked { display: flex; align-items: center; gap: 4px; margin-bottom: -6px; border-bottom: var(--w-bw) solid var(--w-line); }
	.linked__open, .options button { display: flex; align-items: center; gap: 10px; flex: 1; min-width: 0; min-height: 34px; padding: 4px 6px; border: 0; border-radius: var(--radius-sm); background: none; color: var(--w-text); font: var(--w-t-ui); text-align: start; cursor: pointer; }
	.linked__open:hover, .options button:hover { background: var(--w-raise); }
	.linked__open:focus-visible, .options button:focus-visible { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	.linked__open span, .options button span { flex: 1; min-width: 0; overflow-wrap: anywhere; }
	small { flex: none; color: var(--w-faint); font: var(--w-t-micro); }
	.preview { display: grid; gap: 8px; padding: 8px 12px; border-inline-start: 2px solid var(--w-line-strong); white-space: pre-wrap; overflow-wrap: anywhere; }
	.preview p { margin: 0; color: var(--w-mute); font: var(--w-t-small); }
	.find { gap: 8px; color: var(--w-faint); }
	.options { max-height: 190px; margin: -4px 0 0; padding: 0; overflow-y: auto; list-style: none; }
	.options button { width: 100%; }
	.options button > :global(svg) { flex: none; color: var(--w-faint); }
	.none { padding: 6px; color: var(--w-mute); font: var(--w-t-small); }
	.archive { margin-inline-end: auto; }

	@media (max-width: 560px) {
		.pair { grid-template-columns: minmax(0, 1fr); }
		.field--hours { max-width: none; }
	}
</style>
