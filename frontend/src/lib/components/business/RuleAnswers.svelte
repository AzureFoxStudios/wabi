<!-- A project form being filled in: its answers become one card. -->
<script lang="ts">
	import { untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import { keepForm, mayDiscard } from '$lib/business/projectDrafts.svelte';
	import { ANSWERS_LENGTH, answersLength, fillIn, type FormQuestion, type Rule } from '$lib/business/projectRules';
	import DraftNote from '$lib/components/ui/DraftNote.svelte';

	let { channelId, rule, questions, saving, onsend, oncancel }: {
		channelId: string; rule: Rule; questions: FormQuestion[]; saving: boolean;
		onsend: (send: () => Promise<unknown>) => void; oncancel: () => void;
	} = $props();
	const id = $props.id();
	const labels = untrack(() => questions.map((question) => question.label));
	/** `asked` are the questions these answers belong to, `left` the answers whose question is gone by now. */
	const words = $state({ answers: labels.map(() => ''), asked: labels, left: [] as { question: string; answer: string }[] });
	const draft = untrack(() => keepForm(channelId, `fill:${rule.ruleId}`, words, { revision: rule.revision, arrived: oncancel }));
	// Somebody may have changed the questions since: every answer goes to its own.
	untrack(() => {
		const before = words.asked.map((question, index) => ({ question, answer: String(words.answers[index] ?? '') }));
		words.answers = labels.map((label) => {
			const at = before.findIndex((one) => one.question === label);
			return at < 0 ? '' : before.splice(at, 1)[0].answer;
		});
		words.left = [...words.left, ...before.filter((one) => one.answer.trim())];
		words.asked = labels;
	});
	const over = $derived(answersLength(rule, words.answers) - ANSWERS_LENGTH);
	function send(): void {
		const answers = [...words.answers];
		onsend(() => draft.send({ what: 'answers', id: rule.ruleId, revision: rule.revision, answers }, ({ operationId, unsure }) => fillIn(channelId, rule, operationId, answers, unsure)));
	}
	async function cancel(): Promise<void> {
		if (!(await mayDiscard(draft.written))) return;
		draft.settle();
		oncancel();
	}
</script>

<form class="fill" inert={saving} aria-label={rule.name} onsubmit={(event) => { event.preventDefault(); send(); }}>
	{#each questions as question, index}<div><label class="w-label" for="{id}-q{index}">{question.label}{#if question.required}{' *'}{/if}</label><textarea id="{id}-q{index}" class="w-field" rows="2" maxlength="2000" required={question.required} bind:value={words.answers[index]}></textarea></div>{/each}
	{#if words.left.length}
		<div class="left"><p>{$_('drafts.questions_gone')}</p>{#each words.left as one}<p><b>{one.question}</b><br />{one.answer}</p>{/each}</div>
	{/if}
	{#if over > 0}<p class="wrong" role="status">{$_('refused.answers_too_long', { values: { n: over } })}</p>{/if}
	<div class="actions"><button type="submit" class="w-btn w-btn--primary" disabled={saving || over > 0 || !words.answers.some((answer) => answer.trim())}>{$_('pflow.au_send')}</button><button type="button" class="w-btn w-btn--quiet" disabled={saving} onclick={() => void cancel()}>{$_('common.cancel')}</button>{#if draft.written}<DraftNote kept={draft.kept} />{/if}</div>
</form>

<style>
	.fill { display: flex; flex-direction: column; gap: 12px; padding: 8px 0; }
	.fill > div:not(.actions) { display: flex; flex-direction: column; }
	.actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 4px; }
	.left p { margin: 0 0 6px; color: var(--w-mute); font: var(--w-t-small); white-space: pre-wrap; overflow-wrap: anywhere; }
	.wrong { margin: 0; color: var(--w-danger); font: var(--w-t-small); }
	textarea.w-field { font: var(--w-t-ui); }
</style>
