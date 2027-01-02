<!--
	One shared project card, opened to read or change (design contract §7.13). The form keeps its
	own draft: when someone else changes the card mid-edit the host hands over the newer revision
	and the draft stays as typed. Closing with unsaved edits asks first.

	It reads as one work package, top to bottom: the title as a heading you can write in, one strip
	with the facts, what stands in the way, then the work itself beside its links and estimate. A
	part that holds nothing is a quiet button until somebody needs it.
-->
<script lang="ts">
	import { tick, untrack } from 'svelte';
	import { _, dateLocale } from '$lib/i18n';
	import { opensWhen } from '$lib/actions/opensWhen';
	import { confirmAction } from '$lib/confirm';
	import type { KanbanColumn, TodoStatus } from '$lib/business/types';
	import { laneLabel, priorityMark } from '$lib/business/plannerBoard';
	import { cardDraft, cardFields, cardHandoff, draftChanged, mergeCardDraft, type CardDraft, type CardPriority, type ListedCard, type ProjectCard, type ProjectMember } from '$lib/business/sharedCards';
	import { keepWords, type By } from '$lib/business/projectDrafts.svelte';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import { thingInForm } from '$lib/context-menu/openThing';
	import { cardThing } from '$lib/business/plannerThings';
	import DraftNote from '$lib/components/ui/DraftNote.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import Select from '$lib/components/ui/Select.svelte';
	import CardWaits from './CardWaits.svelte';
	import WholeCard from './WholeCard.svelte';

	type SendCard = (run: (by: By<ProjectCard>) => Promise<ProjectCard>) => Promise<ProjectCard>;
	interface Props {
		channelId: string;
		/** The card being edited (its newest revision), or null for a new one. */
		card: ProjectCard | null;
		/** Lane of a new card, when somebody chose one. */
		status?: TodoStatus;
		/** Due day of a new card, as a date field writes it (2026-09-23). */
		dueDate?: string;
		cards: ListedCard[];
		members: ProjectMember[];
		columns: KanbanColumn[];
		saving?: boolean;
		error?: string;
		/** The host makes the request through `send`, which keeps the draft until the server has it. */
		onsave: (fields: ReturnType<typeof cardFields>, send: SendCard) => void;
		onarchive: (fields: ReturnType<typeof cardFields>, send: SendCard) => void;
		onclose: () => void;
	}
	let { channelId, card, status, dueDate = '', cards, members, columns, saving = false, error = '', onsave, onarchive, onclose }: Props = $props();

	let opened = untrack(() => (card ? cardDraft(card) : { ...cardDraft(null, status ?? 'todo'), dueDate }));
	const draft = $state(untrack(() => structuredClone(opened)));
	const kept = untrack(() => keepWords<{ draft: CardDraft; opened: CardDraft }>(channelId, `card:${card?.taskId ?? 'new'}`, () => {
		const now = $state.snapshot(draft) as CardDraft;
		return draftChanged(now, opened) ? { draft: now, opened } : null;
	}, () => onclose()));
	const sendCard = (fields: ReturnType<typeof cardFields>): SendCard => (run) =>
		kept.send(card ? { what: 'card-change', id: card.taskId, revision: card.revision, fields } : { what: 'card', fields }, run);
	let seenRevision = untrack(() => card?.revision);
	/** Text both people wrote while the card was open: this person's is in the form, theirs is told. */
	let both = $state<{ label: string; theirs: string }[]>([]);
	$effect(() => {
		if (!card || card.revision === seenRevision) return;
		seenRevision = card.revision;
		const theirs = cardDraft(card);
		untrack(() => {
			take(opened, $state.snapshot(draft) as CardDraft, theirs);
			opened = theirs;
		});
	});
	/** What was typed on an older card, put on the newer one. */
	function take(from: CardDraft, typed: CardDraft, theirs: CardDraft): void {
		const merged = mergeCardDraft(from, typed, theirs);
		Object.assign(draft, structuredClone(merged.draft));
		const linked = (ids: string[]) => ids.map((id) => cards.find((one) => one.taskId === id)?.title ?? $_('spb.unavailable_card')).join(' · ');
		const told: Record<keyof CardDraft, () => [string, string]> = {
			title: () => [$_('kanban_task.title'), theirs.title],
			description: () => [$_('kanban_task.description'), theirs.description],
			notes: () => [$_('places.notes'), theirs.notes],
			status: () => [$_('kanban_task.status'), stateName(theirs.status)],
			priority: () => [$_('kanban_task.priority'), priorityOptions.find((one) => one.value === theirs.priority)?.label ?? theirs.priority],
			dueDate: () => [$_('kanban_task.due_date'), theirs.dueDate],
			assigneeUserId: () => [$_('kanban_task.assignee'), memberName(Number(theirs.assigneeUserId) || null)],
			estimateHours: () => [$_('spb.estimate_label'), String(theirs.estimateHours ?? '')],
			blockedReason: () => [$_('spb.blocked'), theirs.blockedReason],
			needsDecision: () => [$_('spb.card_decision'), theirs.decisionQuestion],
			decisionQuestion: () => [$_('spb.the_question'), theirs.decisionQuestion],
			decisionFallback: () => [$_('spb.if_nobody'), theirs.decisionFallback],
			decisionDeadline: () => [$_('spb.answer_by'), theirs.decisionDeadline],
			checklist: () => [$_('office.editor.block_checklist'), theirs.checklist.map((item) => (item.done ? `✓ ${item.title}` : item.title)).join(' · ')],
			relatedTaskIds: () => [$_('spb.linked'), linked(theirs.relatedTaskIds)],
			waitsOnTaskIds: () => [$_('pflow.waits_on'), linked(theirs.waitsOnTaskIds)]
		};
		both = merged.both.map((key) => told[key]()).map(([label, theirs]) => ({ label, theirs }));

	}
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

	// What stands in the way: shown once it says something, or once somebody asked for it.
	let blockedOpen = $state(untrack(() => Boolean(draft.blockedReason)));
	$effect(() => { if (draft.blockedReason) blockedOpen = true; });
	let form = $state<HTMLFormElement>();
	/** Showing or hiding a part takes the pressed button away, so the focus goes on by hand. */
	async function focusOn(selector: string): Promise<void> {
		await tick();
		form?.querySelector<HTMLElement>(selector)?.focus();
	}
	function setBlocked(on: boolean): void {
		blockedOpen = on;
		if (!on) draft.blockedReason = '';
		void focusOn(on ? '#card-blocked' : '#card-add-blocked');
	}
	function setDecision(on: boolean): void {
		draft.needsDecision = on;
		void focusOn(on ? '#card-question' : '#card-add-decision');
	}

	/** A text field as tall as its text. The title always fits; the longer ones only grow, so a height set by hand stays. */
	function fit(node: HTMLTextAreaElement, _text: string) {
		const exact = node.id === 'card-title';
		const measure = () => {
			if (exact) node.style.height = 'auto';
			const edges = node.offsetHeight - node.clientHeight;
			if (exact || node.scrollHeight > node.clientHeight) node.style.height = `${node.scrollHeight + edges}px`;
		};
		void tick().then(measure);
		window.addEventListener('resize', measure);
		return { update: () => void tick().then(measure), destroy: () => window.removeEventListener('resize', measure) };
	}
	/** The title is one line of text that may wrap: Enter saves, as in a single-line field. */
	function titleKey(event: KeyboardEvent): void {
		if (event.key !== 'Enter' || event.isComposing) return;
		event.preventDefault();
		form?.requestSubmit();
	}

	const ticked = $derived(draft.checklist.filter((item) => item.done).length);
	const mark = $derived(priorityMark(draft.priority));

	let finding = $state(false);
	let linkSearch = $state('');
	let inspected = $state('');

	const missingTitle = $derived(!draft.title.trim());
	const cardName = (id: string) => cards.find((item) => item.taskId === id);
	const stateName = (value: string) => {
		const column = columns.find((item) => item.id === value);
		return column ? laneLabel(column) : value.replaceAll('_', ' ');
	};
	const memberName = (id: number | null | undefined, unknown = $_('kan.opt_unassigned')) => members.find((member) => member.id === id)?.name ?? unknown;
	const lastChange = $derived(card ? $_('spb.last_change', { values: {
		name: memberName(card.updatedByUserId, $_('project_schedule.member_id', { values: { id: card.updatedByUserId } })),
		date: new Date(card.updatedAtMicros / 1000).toLocaleDateString($dateLocale, { month: 'short', day: 'numeric' })
	} }) : '');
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
			: []),
		{ value: 'missing', label: $_('spb.someone_missing'), hint: $_('spb.assignee_hint'), disabled: true }
	]);

	async function close(): Promise<void> {
		if (saving) return;
		if (draftChanged($state.snapshot(draft), opened)) {
			const discard = await confirmAction({ title: $_('spb.discard_title'), body: $_('spb.discard_body'), confirm: $_('common.discard'), danger: true });
			if (!discard) return;
		}
		kept.settle();
		onclose();
	}
	async function archive(): Promise<void> {
		// Nothing in the app brings an archived card back.
		if (await confirmAction({ title: $_('spb.archive_title', { values: { title: draft.title } }), body: $_('spb.archive_body'), confirm: $_('spb.archive'), danger: true })) { const now = fields('archived'); onarchive(now, sendCard(now)); }
	}
	// What was begun here before and not saved comes back, on the card as it is now.
	untrack(() => {
		const before = kept.before;
		if (!before?.draft || !before.opened) return;
		// A new card stays in the lane and on the day it was begun in, unless another one was chosen now.
		take(before.opened, before.draft, card ? opened : { ...opened, status: status ?? before.draft.status, dueDate: dueDate || before.draft.dueDate });
	});
	const waited = untrack(() => both.length > 0);
	const fields = (next?: TodoStatus) => cardFields($state.snapshot(draft), next, card);
</script>

<BaseModal isOpen onClose={() => void close()} size="lg" padded title={card ? $_('spb.edit_card') : $_('spb.new_card')} note={lastChange} initialFocus="#card-title" panelClass="project-card-dialog" menu={card && thingInForm(cardThing(card, { open: () => {} }))}>
	<form bind:this={form} id="project-card-form" inert={saving} class="card-form" aria-label={card ? $_('spb.edit_card_aria') : $_('spb.create_card_aria')} onsubmit={(event) => { event.preventDefault(); if (!missingTitle && !saving) { const now = fields(); onsave(now, sendCard(now)); } }}>
		<textarea id="card-title" class="title" aria-label={$_('kanban_task.title')} placeholder={$_('kanban_task.title_ph')} rows="1" maxlength="200" required
			bind:value={() => draft.title, (value) => (draft.title = value.replace(/\s*\n\s*/g, ' '))} use:fit={draft.title} onkeydown={titleKey}></textarea>

		<div class="facts">
			<div class="fact">
				<span class="fact__name">{$_('kanban_task.status')}</span>
				<Select class="card-select" ariaLabel={$_('kanban_task.status')} heading={$_('kanban_task.status')} options={statusOptions} value={draft.status} onchange={(value) => (draft.status = value as TodoStatus)} />
			</div>
			<div class="fact">
				<span class="fact__name">{$_('kanban_task.priority')}{#if mark}<span class="w-dot w-dot--{mark.tone}" aria-hidden="true"></span>{/if}</span>
				<Select class="card-select" ariaLabel={$_('kanban_task.priority')} heading={$_('kanban_task.priority')} options={priorityOptions} value={draft.priority} onchange={(value) => (draft.priority = value as CardPriority)} />
			</div>
			<div class="fact">
				<span class="fact__name">{$_('kanban_task.assignee')}</span>
				<Select class="card-select" ariaLabel={$_('kanban_task.assignee')} heading={$_('kanban_task.assignee')} options={assigneeOptions} value={draft.assigneeUserId} onchange={(value) => (draft.assigneeUserId = value)} />
			</div>
			<div class="fact">
				<label class="fact__name" for="card-due">{$_('kanban_task.due_date')}</label>
				<input id="card-due" class="fact__date" type="date" bind:value={draft.dueDate} />
			</div>
		</div>

		<!-- What stands in the way. Each kind is one `.signal`, as on the card's face (business/cardFace.ts):
		     another kind, like a card this one waits for, goes beside these two. -->
		<div class="signals">
			{#if blockedOpen}
				<div class="signal">
					<span class="w-dot w-dot--danger" aria-hidden="true"></span>
					<label class="signal__name" for="card-blocked">{$_('spb.blocked')}</label>
					<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('spb.clear_block')} title={$_('spb.clear_block')} onclick={() => setBlocked(false)}><Icon name="x" size={14} /></button>
					<input id="card-blocked" class="w-field signal__body" maxlength="300" bind:value={draft.blockedReason} placeholder={$_('spb.blocked_ph')} />
				</div>
			{/if}
			{#if draft.needsDecision}
				<div class="signal" role="group" aria-labelledby="card-decision" aria-describedby="card-decision-hint">
					<span class="w-dot w-dot--accent" aria-hidden="true"></span>
					<p class="signal__name"><span id="card-decision">{$_('spb.card_decision')}</span> <small class="sr-only" id="card-decision-hint">{$_('spb.waiting_decision')}</small></p>
					<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('spb.drop_decision')} title={$_('spb.drop_decision')} onclick={() => setDecision(false)}><Icon name="x" size={14} /></button>
					<div class="signal__body question">
						<div class="field">
							<label class="fact__name" for="card-question">{$_('spb.the_question')}</label>
							<input id="card-question" class="w-field" maxlength="300" bind:value={draft.decisionQuestion} placeholder={$_('spb.question_ph')} />
						</div>
						<div class="field">
							<label class="fact__name" for="card-fallback">{$_('spb.if_nobody')}</label>
							<input id="card-fallback" class="w-field" maxlength="300" bind:value={draft.decisionFallback} placeholder={$_('spb.fallback_ph')} />
						</div>
						<div class="field">
							<label class="fact__name" for="card-answer-by">{$_('spb.answer_by')}</label>
							<input id="card-answer-by" class="w-field" type="date" bind:value={draft.decisionDeadline} />
						</div>
					</div>
				</div>
			{/if}
			{#if !blockedOpen || !draft.needsDecision}
				<div class="adds">
					{#if !blockedOpen}<button type="button" id="card-add-blocked" class="w-btn w-btn--quiet w-btn--sm" onclick={() => setBlocked(true)}><Icon name="plus" size={14} />{$_('spb.mark_blocked')}</button>{/if}
					{#if !draft.needsDecision}<button type="button" id="card-add-decision" class="w-btn w-btn--quiet w-btn--sm" onclick={() => setDecision(true)}><Icon name="plus" size={14} />{$_('spb.ask_decision')}</button>{/if}
				</div>
			{/if}
		</div>

		<CardWaits taskId={card?.taskId} {cards} bind:waits={draft.waitsOnTaskIds} {stateName} />

		<div class="package">
			<div class="work">
				<div class="field">
					<label class="w-label" for="card-description">{$_('kanban_task.description')}</label>
					<textarea id="card-description" class="w-field" bind:value={draft.description} use:fit={draft.description} maxlength="16000" rows="3"></textarea>
				</div>

				<section class="block" aria-labelledby="card-checklist">
					<header>
						<h3 class="w-label" id="card-checklist">{$_('office.editor.block_checklist')}</h3>
						{#if draft.checklist.length}<span class="count" class:is-complete={ticked === draft.checklist.length}><span class="count__bar" aria-hidden="true"><span style:width={`${(ticked / draft.checklist.length) * 100}%`}></span></span>{ticked}/{draft.checklist.length}</span>{/if}
					</header>
					{#each draft.checklist as item, index (item.id)}
						<div class="step">
							<input class="w-check" type="checkbox" bind:checked={item.done} aria-label={$_('spb.complete_item', { values: { n: index + 1 } })} />
							<input class="step__text" class:is-done={item.done} bind:value={item.title} maxlength="500" aria-label={$_('spb.checklist_item', { values: { n: index + 1 } })} required />
							<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('spb.remove_item', { values: { n: index + 1 } })} onclick={() => (draft.checklist = draft.checklist.filter((other) => other.id !== item.id))}><Icon name="x" size={14} /></button>
						</div>
					{:else}<p class="help">{$_('spb.checklist_help')}</p>{/each}
					<button type="button" class="w-btn w-btn--quiet w-btn--sm add" disabled={draft.checklist.length >= 100} onclick={() => draft.checklist.push({ id: crypto.randomUUID(), title: '', done: false })}><Icon name="plus" size={14} />{$_('spb.add_step')}</button>
				</section>

				<div class="field">
					<label class="w-label" for="card-notes">{$_('places.notes')}</label>
					<textarea id="card-notes" class="w-field" bind:value={draft.notes} use:fit={draft.notes} maxlength="16000" rows="3" placeholder={$_('spb.notes_ph')}></textarea>
				</div>
			</div>

			<div class="beside">
				<section class="block" aria-labelledby="card-linked">
					<h3 class="w-label" id="card-linked">{$_('spb.linked')}</h3>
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
								<WholeCard card={target} inline>
									{#snippet children(whole)}
										<p>{whole?.description || $_('spb.no_description')}</p>
										{#if whole?.notes}<p>{whole.notes}</p>{/if}
									{/snippet}
								</WholeCard>
								<small>{$_('kan.kick_assignee')}: {memberName(target.assigneeUserId)}</small>
							</div>
						{/if}
					{/each}
					<p class="help">{draft.relatedTaskIds.length ? $_('spb.link_help') : $_('spb.linked_help')}</p>
					<button type="button" class="w-btn w-btn--quiet w-btn--sm add" aria-expanded={finding} onclick={() => { finding = !finding; if (finding) void focusOn('#card-find'); }}><Icon name={finding ? 'chevUp' : 'plus'} size={14} />{$_('spb.link_card')}</button>
					{#if finding}
						<div class="w-field w-field--chrome find"><Icon name="search" size={16} /><input id="card-find" bind:value={linkSearch} aria-label={$_('spb.find_cards')} placeholder={$_('spb.find_ph')} /></div>
						<ul class="options">
							{#each candidates as item (item.taskId)}
								<li><button type="button" onclick={() => (draft.relatedTaskIds = [...draft.relatedTaskIds, item.taskId])}><span>{item.title}</span><small>{stateName(item.status)} · {memberName(item.assigneeUserId)}</small></button></li>
							{:else}<li class="none">{$_('spb.no_match_cards')}</li>{/each}
						</ul>
					{/if}
				</section>

				<div class="field">
					<label class="w-label" for="card-estimate">{$_('spb.estimate_label')}</label>
					<input id="card-estimate" class="w-field" type="number" min="0" max="10000" step="0.25" inputmode="decimal" bind:value={draft.estimateHours} placeholder={$_('spb.estimate_ph')} aria-describedby="card-estimate-hint" />
					<p class="help" id="card-estimate-hint">{$_('spb.estimate_help')}</p>
				</div>
			</div>
		</div>

		{#if card}
			<section class="part">
				<div class="handoff">
					<p id="handoff-sharing" class="help">{$_('spb.saved_only')}</p>
					<button type="button" class="w-btn" aria-describedby="handoff-sharing" onclick={copyHandoff} disabled={copying}>
						<Icon name="copy" size={16} />{$_('spb.copy_handoff')}
					</button>
				</div>
				<p role="status" class="help">{failed ? $_('spb.handoff_failed') : copied === handoff ? $_('spb.handoff_copied') : ''}</p>
				<details use:opensWhen={failed}>
					<summary class="w-disclosure"><Icon name="chevRight" size={16} />{$_('spb.preview_handoff')}</summary>
					<textarea bind:this={preview} class="w-field" aria-label={$_('spb.preview_handoff')} rows="8" readonly value={handoff}></textarea>
				</details>
			</section>
		{/if}

		{#if error || waited}
			<div use:reveal>
				<Notice tone={error ? 'danger' : 'warn'} title={error || $_('drafts.moved_on')} />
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
		{#if kept.written}<DraftNote kept={kept.kept} />{/if}
		<button type="submit" form="project-card-form" class="w-btn w-btn--primary" aria-busy={saving} disabled={saving || missingTitle}>{$_('spb.save_card')}</button>
	</footer>
</BaseModal>

<style>
	/* The frame says only what this is; the card's own title is the heading. */
	:global(.project-card-dialog .w-dialog__head) { align-items: center; }
	:global(.project-card-dialog .w-dialog__title) { color: var(--w-faint); font: var(--w-t-kicker); letter-spacing: 0.12em; text-transform: uppercase; }
	:global(.project-card-dialog .w-dialog__note) { font: var(--w-t-micro); text-align: end; }

	.card-form { container: card / inline-size; display: flex; flex-direction: column; gap: 20px; padding-bottom: 8px; color: var(--w-text); }
	.field { display: flex; flex-direction: column; min-width: 0; }
	textarea.w-field { max-height: 420px; font: var(--w-t-ui); }
	.help { margin: 0; color: var(--w-mute); font: var(--w-t-small); text-wrap: pretty; }
	.field > .help { margin-top: 6px; }

	/* The title's own rule is the strip's top rule, so there is one line and it lights up while you write. */
	.title { position: relative; display: block; box-sizing: border-box; width: 100%; margin: 0; padding: 0 0 12px; overflow: hidden; border: 0; border-bottom: var(--w-bw) solid var(--w-line); border-radius: 0; background: none; color: var(--w-text); font: var(--w-t-title); letter-spacing: 0.005em; resize: none; outline: none; }
	.title::placeholder { color: var(--w-faint); opacity: 1; }
	.title:hover { border-bottom-color: var(--w-line-strong); }
	.title:focus { border-bottom-color: var(--w-accent); box-shadow: 0 1px 0 0 var(--w-accent); }

	/* The facts: one strip between two rules, a hairline between each. */
	.facts { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); margin-top: -20px; border-bottom: var(--w-bw) solid var(--w-line); }
	.fact { display: flex; flex-direction: column; gap: 2px; min-width: 0; padding: 10px 12px 8px; border-inline-start: var(--w-bw) solid var(--w-line); }
	.fact:first-child { padding-inline-start: 0; border-inline-start: 0; }
	.fact__name { display: flex; align-items: center; gap: 6px; margin: 0; color: var(--w-mute); font: var(--w-t-caption); }
	:global(.project-card-dialog .card-select), .fact__date { box-sizing: border-box; width: calc(100% + 16px); max-width: none; margin-inline: -8px; padding-inline: 8px; border: var(--w-bw) solid transparent; border-radius: var(--radius-md); background: none; box-shadow: none; color: var(--w-text); font: var(--w-t-label); }
	:global(.project-card-dialog .card-select) { justify-content: space-between; }
	.fact__date { height: 32px; min-width: 0; cursor: text; }
	:global(.project-card-dialog .card-select:hover), .fact__date:hover { background: color-mix(in srgb, var(--w-raise) 70%, transparent); }
	.fact__date:focus { border-color: var(--w-accent); box-shadow: var(--w-ring); outline: none; }
	:global(:root[data-char='contrast'] .project-card-dialog .card-select), :global(:root[data-char='contrast']) .fact__date { border-color: var(--w-line-strong); }
	input[type='date'] { color-scheme: light dark; }
	:global(:root[data-mode='light']) input[type='date'] { color-scheme: light; }
	:global(:root[data-mode='dark']) input[type='date'] { color-scheme: dark; }

	.signals { display: grid; gap: 14px; }
	.signal { display: grid; grid-template-columns: 7px minmax(0, 1fr) auto; align-items: center; gap: 4px 10px; }
	.signal__name { margin: 0; color: var(--w-text); font: var(--w-t-label); }
	.signal__body { grid-column: 2 / -1; }
	.question { display: grid; grid-template-columns: minmax(0, 1fr) 160px; gap: 12px; }
	.question .field { gap: 4px; }
	.question .field:first-child { grid-column: 1 / -1; }
	.adds { display: flex; flex-wrap: wrap; gap: 4px; margin: -6px 0 -6px -10px; }

	/* The work on the left; what it is tied to, and how long it takes, beside it. */
	.package { display: grid; grid-template-columns: minmax(0, 1fr) 232px; gap: 24px; padding-top: 20px; border-top: var(--w-bw) solid var(--w-line); }
	.work, .beside { display: flex; flex-direction: column; gap: 24px; min-width: 0; }
	.beside { padding-inline-start: 24px; border-inline-start: var(--w-bw) solid var(--w-line); }
	.block { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
	.block header { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
	.block h3 { margin: 0; }
	.add { align-self: flex-start; margin-inline-start: -10px; }
	.count { display: flex; align-items: center; gap: 8px; color: var(--w-mute); font: var(--w-t-mono); font-variant-numeric: tabular-nums; }
	.count__bar { width: 64px; height: 2px; overflow: hidden; background: var(--w-line-strong); }
	.count__bar > span { display: block; height: 100%; background: var(--w-accent); }
	.count.is-complete .count__bar > span { background: var(--w-ok); }

	/* Steps are lines of a list, not boxes. */
	.step { display: grid; grid-template-columns: 16px minmax(0, 1fr) auto; align-items: center; gap: 10px; border-bottom: var(--w-bw) solid var(--w-line); }
	.step + .step { margin-top: -6px; }
	.step:focus-within { border-bottom-color: var(--w-accent); }
	.step__text { box-sizing: border-box; width: 100%; min-width: 0; height: 34px; margin: 0; padding: 0; border: 0; background: none; color: var(--w-text); font: var(--w-t-ui); text-overflow: ellipsis; outline: none; }
	.step__text.is-done { color: var(--w-mute); }

	.theirs { margin: 6px 0 0; font: var(--w-t-small); }
	.theirs dt { color: var(--w-mute); }
	.theirs dd { margin: 0 0 8px; color: var(--w-text); white-space: pre-wrap; overflow-wrap: anywhere; }

	.part { display: flex; flex-direction: column; gap: 6px; padding-top: 16px; border-top: var(--w-bw) solid var(--w-line); }
	.handoff { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 10px 24px; }
	.handoff button, .part summary { min-height: 44px; }

	.linked { display: flex; align-items: center; gap: 4px; border-bottom: var(--w-bw) solid var(--w-line); }
	.linked__open, .options button { display: flex; flex-direction: column; gap: 2px; flex: 1; min-width: 0; min-height: 34px; margin-inline: -6px; padding: 6px; border: 0; border-radius: var(--radius-sm); background: none; color: var(--w-text); font: var(--w-t-ui); text-align: start; cursor: pointer; }
	.linked__open:hover, .options button:hover { background: var(--w-raise); }
	.linked__open:focus-visible, .options button:focus-visible { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	.linked__open span, .options button span { min-width: 0; overflow-wrap: anywhere; }
	small { color: var(--w-faint); font: var(--w-t-micro); }
	.preview { display: grid; gap: 8px; padding: 4px 0 8px; white-space: pre-wrap; overflow-wrap: anywhere; }
	.preview p { margin: 0; color: var(--w-mute); font: var(--w-t-small); }
	.find { gap: 8px; color: var(--w-faint); }
	.options { max-height: 220px; margin: 0; padding: 0 6px; overflow-y: auto; list-style: none; }
	.options button { width: calc(100% + 12px); }
	.none { color: var(--w-mute); font: var(--w-t-small); }
	.archive { margin-inline-end: auto; }

	@container card (max-width: 560px) {
		.facts { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
		.fact:nth-child(odd) { padding-inline-start: 0; border-inline-start: 0; }
		.fact:nth-child(n + 3) { border-top: var(--w-bw) solid var(--w-line); }
		.package, .question, .handoff { grid-template-columns: minmax(0, 1fr); }
		.beside { padding: 20px 0 0; border-inline-start: 0; border-top: var(--w-bw) solid var(--w-line); }
		.handoff button { justify-self: start; }
	}
	@media (max-width: 599px) {
		:global(.project-card-dialog .w-dialog__note) { text-align: start; }
	}
	@media (pointer: coarse) {
		.fact__date, .step__text { height: 44px; }
	}
</style>
