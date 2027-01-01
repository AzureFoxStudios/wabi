<!-- Sets up an automation, or changes one: when this happens, make this card. -->
<script lang="ts">
	import { untrack } from 'svelte';
	import { _, currentLocale } from '$lib/i18n';
	import { linesProblem, whyNot } from '$lib/business/projectRefusal';
	import type { ProjectMember } from '$lib/business/sharedCards';
	import { MOST_QUESTIONS, QUESTION_LENGTH, changeRule, createRule, dayNames, minutesOf, questionsFrom, questionsText, timeOf, TRIGGERS, type Rule, type RuleTrigger, type TriggerKind } from '$lib/business/projectRules';
	import { keepForm, mayDiscard } from '$lib/business/projectDrafts.svelte';
	import DraftNote from '$lib/components/ui/DraftNote.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import Select from '$lib/components/ui/Select.svelte';

	let { channelId, members, rule = null, gone = '', onsaved, oncancel }: {
		channelId: string; members: ProjectMember[]; rule?: Rule | null;
		/** The automation these words were for, when somebody has removed it: saved here they make a new one. */
		gone?: string;
		onsaved: () => void; oncancel: () => void;
	} = $props();
	const id = $props.id();
	const old = untrack(() => rule);
	const was = old?.trigger;
	const words = $state({
		name: old?.name ?? '', kind: (was?.kind ?? 'schedule') as string,
		days: was?.kind === 'schedule' ? [...was.weekdays] : [0], time: was?.kind === 'schedule' ? timeOf(was.minuteOfDay) : '08:00',
		titleHas: was?.kind === 'card_finished' ? was.titleHas : '', daysBefore: was?.kind === 'card_due' ? was.daysBefore : 1,
		questions: was?.kind === 'form' ? questionsText(was.questions) : '',
		title: old?.card.title ?? '', description: old?.card.description ?? '', priority: old?.card.priority ?? 'medium',
		assignee: old?.card.assigneeUserId == null ? '' : String(old.card.assigneeUserId), due: old?.card.dueInDays ?? null
	});
	const draft = untrack(() => keepForm(channelId, `rule:${old?.ruleId ?? (gone || 'new')}`, words, { revision: old?.revision, arrived: onsaved }));
	let saving = $state(false);
	let error = $state(untrack(() => gone) ? $_('drafts.rule_gone') : '');
	const movedOn = $derived(!draft.looking && draft.written && old && draft.before && draft.before.revision !== old.revision);

	const trigger = $derived.by((): RuleTrigger | null => {
		const minutes = minutesOf(words.time);
		const asked = questionsFrom(words.questions);
		switch (words.kind as TriggerKind) {
			case 'schedule': return words.days.length && minutes !== null ? { kind: 'schedule', weekdays: [...words.days].sort(), minuteOfDay: minutes, utcOffsetMinutes: -new Date().getTimezoneOffset() } : null;
			case 'card_finished': return { kind: 'card_finished', titleHas: words.titleHas.trim() };
			case 'card_due': return Number.isInteger(words.daysBefore) && words.daysBefore >= 0 && words.daysBefore <= 60 ? { kind: 'card_due', daysBefore: words.daysBefore } : null;
			case 'form': return asked.length && asked.length <= MOST_QUESTIONS ? { kind: 'form', questions: asked } : null;
			default: return { kind: words.kind as 'card_ready' };
		}
	});
	/** What the server would refuse is said while it is typed. */
	const wrong = $derived.by(() => {
		if (words.kind !== 'form') return '';
		const asked = questionsFrom(words.questions).length;
		return asked > MOST_QUESTIONS ? $_('refused.too_many_questions', { values: { n: asked, most: MOST_QUESTIONS } }) : linesProblem(words.questions.replace(/[ \t]*\*+[ \t]*$/gm, ''), QUESTION_LENGTH);
	});
	const ready = $derived(!!words.name.trim() && !!words.title.trim() && !!trigger && !wrong && !saving);
	const people = $derived([{ value: '', label: $_('kan.opt_unassigned') }, ...members.map((member) => ({ value: String(member.id), label: member.isBot ? $_('pflow.name_ai', { values: { name: member.name } }) : member.name }))]);

	async function save(): Promise<void> {
		if (!ready || !trigger) return;
		saving = true;
		error = '';
		const { due } = words;
		const rule = { name: words.name.trim(), trigger, card: { title: words.title.trim(), description: words.description.trim(), priority: words.priority, assigneeUserId: words.assignee ? Number(words.assignee) : null, dueInDays: due == null || !Number.isInteger(due) ? null : Math.min(366, Math.max(0, due)) } };
		try {
			if (old) await draft.send<Rule>({ what: 'rule-change', id: old.ruleId, revision: old.revision, words: rule }, ({ onto }) => changeRule(channelId, onto ?? old, 'on', rule));
			else await draft.send({ what: 'rule', words: rule }, ({ operationId, correct }) => createRule(channelId, operationId, rule, correct));
			onsaved();
		} catch (cause) { error = whyNot(cause, old ? { changed: $_('refused.changed_press_again') } : {}); } finally { saving = false; }
	}
	async function cancel(): Promise<void> {
		if (!(await mayDiscard(draft.written))) return;
		draft.settle();
		oncancel();
	}
	const start = (node: HTMLElement) => untrack(() => node.focus());
</script>

<form class="rule-form" inert={saving} aria-label={$_('pflow.au_new')} onsubmit={(event) => { event.preventDefault(); void save(); }}>
	<div><label class="w-label" for="{id}-name">{$_('pflow.au_name')}</label><input id="{id}-name" class="w-field" maxlength="100" required bind:value={words.name} use:start /></div>
	<fieldset>
		<legend>{$_('pflow.au_when')}</legend>
		<Select ariaLabel={$_('pflow.au_when')} heading={$_('pflow.au_when')} options={TRIGGERS.map((value) => ({ value, label: $_(`pflow.au_on_${value}`) }))} bind:value={words.kind} />
		{#if words.kind === 'schedule'}
			<div class="days" role="group" aria-label={$_('pflow.au_days')}>
				{#each dayNames($currentLocale ?? undefined) as day, index}<button type="button" class="w-btn w-btn--sm" class:chosen={words.days.includes(index)} aria-pressed={words.days.includes(index)} onclick={() => (words.days = words.days.includes(index) ? words.days.filter((one) => one !== index) : [...words.days, index])}>{day}</button>{/each}
			</div>
			<div class="short"><label class="w-label" for="{id}-time">{$_('pflow.au_time')}</label><input id="{id}-time" class="w-field" type="time" required bind:value={words.time} /></div>
		{:else if words.kind === 'card_finished'}
			<div><label class="w-label" for="{id}-has">{$_('pflow.au_title_has')}</label><input id="{id}-has" class="w-field" maxlength="100" bind:value={words.titleHas} /></div>
		{:else if words.kind === 'card_due'}
			<div class="short"><label class="w-label" for="{id}-before">{$_('pflow.au_days_before')}</label><input id="{id}-before" class="w-field" type="number" min="0" max="60" required bind:value={words.daysBefore} /></div>
		{:else if words.kind === 'form'}
			<div><label class="w-label" for="{id}-questions">{$_('pflow.au_questions')}</label><textarea id="{id}-questions" class="w-field" rows="4" maxlength="6000" required aria-describedby="{id}-questions-wrong" bind:value={words.questions} placeholder={$_('pflow.au_questions_ph')}></textarea><p class="wrong" id="{id}-questions-wrong" role="status">{wrong}</p></div>
		{/if}
	</fieldset>
	<fieldset>
		<legend>{$_('pflow.au_then')}</legend>
		<div><label class="w-label" for="{id}-title">{$_('pflow.au_card_title')}</label><input id="{id}-title" class="w-field" maxlength="200" required bind:value={words.title} aria-describedby="{id}-hint" /><p id="{id}-hint">{$_('pflow.au_title_hint')}</p></div>
		<div><label class="w-label" for="{id}-text">{$_('pflow.au_card_text')}</label><textarea id="{id}-text" class="w-field" rows="2" maxlength="4000" bind:value={words.description}></textarea></div>
		<div class="row">
			<Select label={$_('pflow.wr_to')} heading={$_('pflow.wr_to')} options={people} bind:value={words.assignee} />
			<Select label={$_('pflow.au_priority')} heading={$_('pflow.au_priority')} options={['low', 'medium', 'high', 'urgent'].map((value) => ({ value, label: $_(`pflow.au_priority_${value}`) }))} bind:value={words.priority} />
			<label class="due">{$_('pflow.au_due')}<input class="w-field" type="number" min="0" max="366" bind:value={words.due} /></label>
		</div>
	</fieldset>
	{#if error || movedOn}<Notice title={error || $_('drafts.moved_on')} />{/if}
	<footer><button type="submit" class="w-btn w-btn--primary" disabled={!ready} aria-busy={saving}>{$_('pflow.au_save')}</button><button type="button" class="w-btn w-btn--quiet" disabled={saving} onclick={() => void cancel()}>{$_('common.cancel')}</button>{#if draft.written}<DraftNote kept={draft.kept} />{/if}</footer>
</form>

<style>
	.rule-form { display: flex; flex-direction: column; gap: 16px; max-width: 40rem; padding: 12px 0 20px; }
	.rule-form div:not(.days, .row) { display: flex; flex-direction: column; min-width: 0; }
	fieldset { display: flex; flex-direction: column; align-items: stretch; gap: 10px; min-width: 0; margin: 0; padding: 0; border: 0; }
	fieldset > :global(.w-select) { align-self: flex-start; }
	legend { margin-bottom: 8px; padding: 0; font: var(--w-t-heading); }
	textarea.w-field { font: var(--w-t-ui); }
	p { margin: 4px 0 0; color: var(--w-mute); font: var(--w-t-small); }
	.wrong { color: var(--w-danger); }
	.wrong:empty { display: none; }
	.days, .row, footer { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
	.chosen { border-color: var(--w-accent); background: var(--w-accent-soft); }
	.short { max-width: 10rem; }
	.due { display: flex; align-items: center; gap: 8px; color: var(--w-mute); font: var(--w-t-ui); }
	.due input { width: 5rem; }
</style>
