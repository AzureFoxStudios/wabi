<!--
	Writes down a decision: the answer to a question on a card, a new one, or one that takes the place
	of an earlier one. The person who saves it agrees with it, unless they choose to only suggest it.
-->
<script lang="ts">
	import { untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import { saveDecision, type Decision } from '$lib/business/projectWorkflow';
	import { whyNot } from '$lib/business/projectRefusal';
	import { keepForm, mayDiscard } from '$lib/business/projectDrafts.svelte';
	import DraftNote from '$lib/components/ui/DraftNote.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';

	let { channelId, card = null, fallback = '', replaces = null, onsaved, oncancel }: {
		channelId: string;
		/** The card whose open question this answers. */
		card?: { taskId: string; question: string } | null;
		fallback?: string;
		replaces?: Decision | null;
		onsaved: (saved: Decision) => void;
		oncancel: () => void;
	} = $props();

	const id = $props.id();
	const fixed = $derived(card?.question ?? replaces?.question ?? '');
	/** `asked` is the question these words answer: the one on the card can be another by now. */
	const words = $state({ question: '', answer: '', reason: '', source: '', asked: untrack(() => fixed) });
	const place = untrack(() => (card ? `decision:card:${card.taskId}` : `decision:${replaces?.decisionId ?? 'new'}`));
	const draft = untrack(() => keepForm(channelId, place, words, { arrived: onsaved }));
	let saving = $state(false);
	let error = $state('');
	const moved = $derived(words.asked !== fixed);
	const ready = $derived(!!(fixed || words.question.trim()) && !!words.answer.trim() && !saving);

	async function save(approve: boolean): Promise<void> {
		if (!ready) return;
		saving = true;
		error = '';
		try {
			const taskId = card?.taskId ?? replaces?.taskId ?? undefined;
			const decision = {
				question: fixed || words.question.trim(), answer: words.answer.trim(), reason: words.reason.trim(), source: words.source.trim(), approve,
				...(taskId ? { taskId } : {}), ...(replaces ? { replacesDecisionId: replaces.decisionId } : {}), ...(card && approve ? { answersCard: true } : {})
			};
			onsaved(await draft.send({ what: 'decision', words: decision }, ({ operationId, correct }) => saveDecision(channelId, { operationId, ...decision }, correct)));
		} catch (cause) {
			error = whyNot(cause, { notAllowed: $_('pflow.not_allowed') });
		} finally { saving = false; }
	}
	async function cancel(): Promise<void> {
		if (!(await mayDiscard(draft.written))) return;
		draft.settle();
		oncancel();
	}
	/** Opened by a press, so the first empty field is where the person goes on. */
	const start = (node: HTMLElement) => untrack(() => node.focus());
</script>

<form class="decision-form" inert={saving} aria-label={$_('pflow.form_aria')} onsubmit={(event) => { event.preventDefault(); void save(true); }}>
	{#if fixed}<p class="asked">{fixed}</p>
	{:else}
		<div><label class="w-label" for="{id}-question">{$_('spb.the_question')}</label><input id="{id}-question" class="w-field" maxlength="300" required bind:value={words.question} use:start /></div>
	{/if}
	<div>
		<label class="w-label" for="{id}-answer">{$_('pflow.answer')}</label>
		{#if fixed}<textarea id="{id}-answer" class="w-field" rows="2" maxlength="2000" required bind:value={words.answer} use:start></textarea>
		{:else}<textarea id="{id}-answer" class="w-field" rows="2" maxlength="2000" required bind:value={words.answer}></textarea>{/if}
		{#if fallback && !words.answer}<button type="button" class="w-btn w-btn--quiet w-btn--sm use" onclick={() => (words.answer = fallback)}>{$_('pflow.use_fallback', { values: { fallback } })}</button>{/if}
	</div>
	<div><label class="w-label" for="{id}-reason">{$_('pflow.why')}</label><textarea id="{id}-reason" class="w-field" rows="2" maxlength="2000" bind:value={words.reason} placeholder={$_('pflow.why_ph')}></textarea></div>
	<div><label class="w-label" for="{id}-source">{$_('pflow.source')}</label><input id="{id}-source" class="w-field" maxlength="500" bind:value={words.source} placeholder={$_('pflow.source_ph')} /></div>
	{#if moved}<Notice tone="info" title={$_('drafts.other_question', { values: { question: words.asked } })} />{/if}
	{#if error}<Notice title={error} />{/if}
	<footer>
		<button type="submit" class="w-btn w-btn--primary" disabled={!ready} aria-busy={saving}>{$_('pflow.save_agreed')}</button>
		<button type="button" class="w-btn" disabled={!ready} onclick={() => void save(false)}>{$_('pflow.save_suggestion')}</button>
		<button type="button" class="w-btn w-btn--quiet" disabled={saving} onclick={() => void cancel()}>{$_('common.cancel')}</button>
		{#if draft.written}<DraftNote kept={draft.kept} />{/if}
	</footer>
</form>

<style>
	.decision-form { display: flex; flex-direction: column; gap: 12px; max-width: 40rem; padding: 12px 0 16px; }
	.decision-form > div { display: flex; flex-direction: column; min-width: 0; }
	.asked { margin: 0; font: var(--w-t-heading); overflow-wrap: anywhere; }
	textarea.w-field { font: var(--w-t-ui); }
	.use { align-self: flex-start; max-width: 100%; height: auto; min-height: 28px; margin: 4px 0 0 -10px; text-align: start; white-space: normal; }
	footer { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
</style>
