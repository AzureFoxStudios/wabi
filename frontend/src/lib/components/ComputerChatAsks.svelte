<!--
	What a T3 Code chat asks, to be answered here. The answers go out together, once. Words of the
	chat are plain text, as everywhere on this page.
-->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { answerOf, pickFor, type ChatForm, type ChatQuestion } from '$lib/computerChats';
	import { computerPicks, writeToComputer } from '$lib/computerChatsLive';

	let { chatKey, form, sent }: { chatKey: string; form: ChatForm; sent: () => void } = $props();
	// With the chat: two machines could give their questions the same number.
	const place = $derived(`${chatKey} ${form.id}`);
	const picks = $derived($computerPicks[place] ?? {});
	const ready = $derived(answerOf(form, picks));
	const tooLong = $derived(!!ready && [...ready.text].length > 20_000);
	const uid = $props.id();

	const pick = (question: ChatQuestion, now: { label: string } | { own: string }) =>
		computerPicks.update((all) => ({ ...all, [place]: { ...all[place], [question.id]: pickFor(question, all[place]?.[question.id], now) } }));
	const ownWords = ({ options, several }: ChatQuestion) => !options.length ? 'own_only' : several ? 'own_more' : 'own_words';
	function send(event: SubmitEvent): void {
		event.preventDefault();
		if (!ready || tooLong) return;
		sent();
		writeToComputer(chatKey, ready.text, ready.answer);
	}
</script>

<form class="answer" onsubmit={send}>
	{#each form.questions as question, n (question.id)}
		<fieldset>
			<legend>{question.text}</legend>
			{#if question.several && question.options.length > 1}<p class="note">{question.least > 1 ? $_('computer_chats.pick_least', { values: { count: question.least } }) : $_('computer_chats.pick_several')}</p>{/if}
			{#if !question.must}<p class="note">{$_('computer_chats.optional')}</p>{/if}
			{#each question.options as option, at (at)}
				<label>
					<input type={question.several ? 'checkbox' : 'radio'} class:w-check={question.several} name="{uid}-{n}" checked={picks[question.id]?.picked.includes(option.label) ?? false} onclick={() => { if (question.several || !question.must || !picks[question.id]?.picked.includes(option.label)) pick(question, { label: option.label }); }} />
					<span>{option.label}{#if option.about}<small>{option.about}</small>{/if}</span>
				</label>
			{/each}
			<textarea class="w-field" rows="1" maxlength="4000" value={picks[question.id]?.own ?? ''} oninput={(event) => pick(question, { own: event.currentTarget.value })}
				placeholder={$_(`computer_chats.${ownWords(question)}`)} aria-label="{question.text}: {$_(`computer_chats.${ownWords(question)}`)}"></textarea>
		</fieldset>
	{/each}
	{#if tooLong}<p class="note" role="status">{$_('computer_chats.too_long')}</p>{/if}
	<button type="submit" class="w-btn w-btn--primary" disabled={!ready || tooLong}>{$_('computer_chats.answer')}</button>
</form>

<style>
	.answer { display: grid; gap: 20px; }
	fieldset { display: grid; gap: 4px; min-width: 0; margin: 0; padding: 0; border: 0; }
	legend { margin-bottom: 8px; padding: 0; white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.55; }
	.note { margin: 0 0 4px; color: var(--w-mute); font: var(--w-t-small); }
	label { display: flex; align-items: flex-start; gap: 10px; padding: 6px 0; line-height: 1.45; overflow-wrap: anywhere; cursor: pointer; }
	input { flex: none; margin: 2px 0 0; accent-color: var(--w-accent); }
	input[type='radio'] { width: 18px; height: 18px; }
	label span { min-width: 0; }
	small { display: block; color: var(--w-mute); font: var(--w-t-small); }
	textarea { box-sizing: border-box; width: 100%; min-height: 40px; max-height: 30vh; margin-top: 4px; padding: 9px 12px; resize: vertical; field-sizing: content; font: inherit; line-height: 1.45; }
	button { justify-self: start; }
	@media (pointer: coarse) { label { min-height: 32px; } textarea { font-size: 16px; } button { min-height: 44px; } }
</style>
