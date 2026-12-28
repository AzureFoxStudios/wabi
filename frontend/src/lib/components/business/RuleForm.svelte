<!-- Sets up an automation, or changes one: when this happens, make this card. -->
<script lang="ts">
	import { untrack } from 'svelte';
	import { _, currentLocale } from '$lib/i18n';
	import { WorkflowError } from '$lib/business/projectWorkflow';
	import type { ProjectMember } from '$lib/business/sharedCards';
	import { changeRule, createRule, dayNames, minutesOf, questionsFrom, questionsText, timeOf, TRIGGERS, type Rule, type RuleTrigger, type TriggerKind } from '$lib/business/projectRules';
	import Notice from '$lib/components/ui/Notice.svelte';
	import Select from '$lib/components/ui/Select.svelte';

	let { channelId, members, rule = null, onsaved, oncancel }: { channelId: string; members: ProjectMember[]; rule?: Rule | null; onsaved: () => void; oncancel: () => void } = $props();
	const id = $props.id();
	const operationId = crypto.randomUUID();
	const old = untrack(() => rule);
	const was = old?.trigger;
	let name = $state(old?.name ?? '');
	let kind = $state<string>(was?.kind ?? 'schedule');
	let days = $state<number[]>(was?.kind === 'schedule' ? [...was.weekdays] : [0]);
	let time = $state(was?.kind === 'schedule' ? timeOf(was.minuteOfDay) : '08:00');
	let titleHas = $state(was?.kind === 'card_finished' ? was.titleHas : '');
	let daysBefore = $state(was?.kind === 'card_due' ? was.daysBefore : 1);
	let questions = $state(was?.kind === 'form' ? questionsText(was.questions) : '');
	let title = $state(old?.card.title ?? '');
	let description = $state(old?.card.description ?? '');
	let priority = $state(old?.card.priority ?? 'medium');
	let assignee = $state(old?.card.assigneeUserId == null ? '' : String(old.card.assigneeUserId));
	let due = $state<number | null>(old?.card.dueInDays ?? null);
	let saving = $state(false);
	let error = $state('');

	const trigger = $derived.by((): RuleTrigger | null => {
		const minutes = minutesOf(time);
		const asked = questionsFrom(questions);
		switch (kind as TriggerKind) {
			case 'schedule': return days.length && minutes !== null ? { kind: 'schedule', weekdays: [...days].sort(), minuteOfDay: minutes, utcOffsetMinutes: -new Date().getTimezoneOffset() } : null;
			case 'card_finished': return { kind: 'card_finished', titleHas: titleHas.trim() };
			case 'card_due': return Number.isInteger(daysBefore) && daysBefore >= 0 && daysBefore <= 60 ? { kind: 'card_due', daysBefore } : null;
			case 'form': return asked.length && asked.length <= 20 ? { kind: 'form', questions: asked } : null;
			default: return { kind: kind as 'card_ready' };
		}
	});
	const ready = $derived(!!name.trim() && !!title.trim() && !!trigger && !saving);
	const people = $derived([{ value: '', label: $_('kan.opt_unassigned') }, ...members.map((member) => ({ value: String(member.id), label: member.isBot ? $_('pflow.name_ai', { values: { name: member.name } }) : member.name }))]);

	async function save(): Promise<void> {
		if (!ready || !trigger) return;
		saving = true;
		error = '';
		const words = { name: name.trim(), trigger, card: { title: title.trim(), description: description.trim(), priority, assigneeUserId: assignee ? Number(assignee) : null, dueInDays: due == null || !Number.isInteger(due) ? null : Math.min(366, Math.max(0, due)) } };
		try {
			if (old) await changeRule(channelId, old, 'on', words); else await createRule(channelId, operationId, words);
			onsaved();
		} catch (cause) {
			const status = cause instanceof WorkflowError ? cause.status : 0;
			error = status === 409 ? $_('pflow.save_changed') : status === 403 ? $_('pflow.rv_not_allowed') : $_('pflow.rv_save_failed');
		} finally { saving = false; }
	}
	const start = (node: HTMLElement) => untrack(() => node.focus());
</script>

<form class="rule-form" aria-label={$_('pflow.au_new')} onsubmit={(event) => { event.preventDefault(); void save(); }}>
	<div><label class="w-label" for="{id}-name">{$_('pflow.au_name')}</label><input id="{id}-name" class="w-field" maxlength="100" required bind:value={name} use:start /></div>
	<fieldset>
		<legend>{$_('pflow.au_when')}</legend>
		<Select ariaLabel={$_('pflow.au_when')} heading={$_('pflow.au_when')} options={TRIGGERS.map((value) => ({ value, label: $_(`pflow.au_on_${value}`) }))} bind:value={kind} />
		{#if kind === 'schedule'}
			<div class="days" role="group" aria-label={$_('pflow.au_days')}>
				{#each dayNames($currentLocale ?? undefined) as day, index}<button type="button" class="w-btn w-btn--sm" class:chosen={days.includes(index)} aria-pressed={days.includes(index)} onclick={() => (days = days.includes(index) ? days.filter((one) => one !== index) : [...days, index])}>{day}</button>{/each}
			</div>
			<div class="short"><label class="w-label" for="{id}-time">{$_('pflow.au_time')}</label><input id="{id}-time" class="w-field" type="time" required bind:value={time} /></div>
		{:else if kind === 'card_finished'}
			<div><label class="w-label" for="{id}-has">{$_('pflow.au_title_has')}</label><input id="{id}-has" class="w-field" maxlength="100" bind:value={titleHas} /></div>
		{:else if kind === 'card_due'}
			<div class="short"><label class="w-label" for="{id}-before">{$_('pflow.au_days_before')}</label><input id="{id}-before" class="w-field" type="number" min="0" max="60" required bind:value={daysBefore} /></div>
		{:else if kind === 'form'}
			<div><label class="w-label" for="{id}-questions">{$_('pflow.au_questions')}</label><textarea id="{id}-questions" class="w-field" rows="4" maxlength="4000" required bind:value={questions} placeholder={$_('pflow.au_questions_ph')}></textarea></div>
		{/if}
	</fieldset>
	<fieldset>
		<legend>{$_('pflow.au_then')}</legend>
		<div><label class="w-label" for="{id}-title">{$_('pflow.au_card_title')}</label><input id="{id}-title" class="w-field" maxlength="200" required bind:value={title} aria-describedby="{id}-hint" /><p id="{id}-hint">{$_('pflow.au_title_hint')}</p></div>
		<div><label class="w-label" for="{id}-text">{$_('pflow.au_card_text')}</label><textarea id="{id}-text" class="w-field" rows="2" maxlength="4000" bind:value={description}></textarea></div>
		<div class="row">
			<Select label={$_('pflow.wr_to')} heading={$_('pflow.wr_to')} options={people} bind:value={assignee} />
			<Select label={$_('pflow.au_priority')} heading={$_('pflow.au_priority')} options={['low', 'medium', 'high', 'urgent'].map((value) => ({ value, label: $_(`pflow.au_priority_${value}`) }))} bind:value={priority} />
			<label class="due">{$_('pflow.au_due')}<input class="w-field" type="number" min="0" max="366" bind:value={due} /></label>
		</div>
	</fieldset>
	{#if error}<Notice title={error} />{/if}
	<footer><button type="submit" class="w-btn w-btn--primary" disabled={!ready} aria-busy={saving}>{$_('pflow.au_save')}</button><button type="button" class="w-btn w-btn--quiet" disabled={saving} onclick={oncancel}>{$_('common.cancel')}</button></footer>
</form>

<style>
	.rule-form { display: flex; flex-direction: column; gap: 16px; max-width: 40rem; padding: 12px 0 20px; }
	.rule-form div:not(.days, .row) { display: flex; flex-direction: column; min-width: 0; }
	fieldset { display: flex; flex-direction: column; align-items: stretch; gap: 10px; min-width: 0; margin: 0; padding: 0; border: 0; }
	fieldset > :global(.w-select) { align-self: flex-start; }
	legend { margin-bottom: 8px; padding: 0; font: var(--w-t-heading); }
	textarea.w-field { font: var(--w-t-ui); }
	p { margin: 4px 0 0; color: var(--w-mute); font: var(--w-t-small); }
	.days, .row, footer { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
	.chosen { border-color: var(--w-accent); background: var(--w-accent-soft); }
	.short { max-width: 10rem; }
	.due { display: flex; align-items: center; gap: 8px; color: var(--w-mute); font: var(--w-t-ui); }
	.due input { width: 5rem; }
</style>
