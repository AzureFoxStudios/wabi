<!--
	Writes down a decision: the answer to a question on a card, a new one, or one that takes the place
	of an earlier one. The person who saves it agrees with it, unless they choose to only suggest it.
-->
<script lang="ts">
	import { untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import { saveDecision, WorkflowError, type Decision } from '$lib/business/projectWorkflow';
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
	const operationId = crypto.randomUUID();
	const fixed = $derived(card?.question ?? replaces?.question ?? '');
	let question = $state('');
	let answer = $state('');
	let reason = $state('');
	let source = $state('');
	let saving = $state(false);
	let error = $state('');
	const ready = $derived(!!(fixed || question.trim()) && !!answer.trim() && !saving);

	async function save(approve: boolean): Promise<void> {
		if (!ready) return;
		saving = true;
		error = '';
		try {
			const taskId = card?.taskId ?? replaces?.taskId ?? undefined;
			onsaved(await saveDecision(channelId, {
				operationId, question: fixed || question.trim(), answer: answer.trim(), reason: reason.trim(), source: source.trim(), approve,
				...(taskId ? { taskId } : {}), ...(replaces ? { replacesDecisionId: replaces.decisionId } : {}), ...(card && approve ? { answersCard: true } : {})
			}));
		} catch (cause) {
			const status = cause instanceof WorkflowError ? cause.status : 0;
			error = status === 409 ? $_('pflow.save_changed') : status === 403 ? $_('pflow.not_allowed') : $_('pflow.save_failed');
		} finally { saving = false; }
	}
	/** Opened by a press, so the first empty field is where the person goes on. */
	const start = (node: HTMLElement) => untrack(() => node.focus());
</script>

<form class="decision-form" aria-label={$_('pflow.form_aria')} onsubmit={(event) => { event.preventDefault(); void save(true); }}>
	{#if fixed}<p class="asked">{fixed}</p>
	{:else}
		<div><label class="w-label" for="{id}-question">{$_('spb.the_question')}</label><input id="{id}-question" class="w-field" maxlength="300" required bind:value={question} use:start /></div>
	{/if}
	<div>
		<label class="w-label" for="{id}-answer">{$_('pflow.answer')}</label>
		{#if fixed}<textarea id="{id}-answer" class="w-field" rows="2" maxlength="2000" required bind:value={answer} use:start></textarea>
		{:else}<textarea id="{id}-answer" class="w-field" rows="2" maxlength="2000" required bind:value={answer}></textarea>{/if}
		{#if fallback && !answer}<button type="button" class="w-btn w-btn--quiet w-btn--sm use" onclick={() => (answer = fallback)}>{$_('pflow.use_fallback', { values: { fallback } })}</button>{/if}
	</div>
	<div><label class="w-label" for="{id}-reason">{$_('pflow.why')}</label><textarea id="{id}-reason" class="w-field" rows="2" maxlength="2000" bind:value={reason} placeholder={$_('pflow.why_ph')}></textarea></div>
	<div><label class="w-label" for="{id}-source">{$_('pflow.source')}</label><input id="{id}-source" class="w-field" maxlength="500" bind:value={source} placeholder={$_('pflow.source_ph')} /></div>
	{#if error}<Notice title={error} />{/if}
	<footer>
		<button type="submit" class="w-btn w-btn--primary" disabled={!ready} aria-busy={saving}>{$_('pflow.save_agreed')}</button>
		<button type="button" class="w-btn" disabled={!ready} onclick={() => void save(false)}>{$_('pflow.save_suggestion')}</button>
		<button type="button" class="w-btn w-btn--quiet" disabled={saving} onclick={oncancel}>{$_('common.cancel')}</button>
	</footer>
</form>

<style>
	.decision-form { display: flex; flex-direction: column; gap: 12px; max-width: 40rem; padding: 12px 0 16px; }
	.decision-form > div { display: flex; flex-direction: column; min-width: 0; }
	.asked { margin: 0; font: var(--w-t-heading); overflow-wrap: anywhere; }
	textarea.w-field { font: var(--w-t-ui); }
	.use { align-self: flex-start; max-width: 100%; height: auto; min-height: 28px; margin: 4px 0 0 -10px; text-align: start; white-space: normal; }
	footer { display: flex; flex-wrap: wrap; gap: 8px; }
</style>
