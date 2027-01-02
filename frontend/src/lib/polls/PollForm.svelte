<script lang="ts">
	import { tick, untrack } from 'svelte';
	import { get } from 'svelte/store';
	import { _ } from '$lib/i18n';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import { channelMessages, sendMessage } from '$lib/socket';
	import { findRow } from '$lib/historyRuns';
	import { editMessage } from '$lib/messageEdits';
	import { filterOutgoing } from '$lib/outgoingFilter';
	import { asBlock, ANSWER_MAX, QUESTION_MAX, endedNow, endsAt, pollIn, votedOn, type Poll, type PollEnds } from './block';
	import { pollDrafts, type PollDraft } from './drafts';
	import { changedWords, filterPoll, firstFields, lockedTo, pollOf, type NoPoll } from './form';

	type EndsChoice = PollEnds | 'kept';

	let {
		channelId,
		poll = null,
		messageId = '',
		replyTo = '',
		question: asked = '',
		onsent,
		onclose
	}: {
		channelId: string;
		poll?: Poll | null;
		messageId?: string;
		replyTo?: string;
		question?: string;
		onsent?: () => void;
		onclose: () => void;
	} = $props();

	const editing = untrack(() => Boolean(messageId));
	const slot = untrack(() => (editing ? null : pollDrafts.open(channelId, () => true, 'form')));
	const first = untrack(() => firstFields(poll, asked, slot?.initial));
	let question = $state(first.question);
	let answers = $state(first.answers);
	let one = $state(first.one);
	let ends = $state<EndsChoice>(untrack(() => (editing && poll?.ends ? 'kept' : first.ends)));
	// The message as it is now. Once somebody has voted the answers stay as they are, also when that happens while this is open.
	const row = $derived(editing ? findRow($channelMessages, channelId, messageId) : undefined);
	const locked = $derived(votedOn(row?.reactions));
	$effect(() => {
		const now = locked ? pollIn(row?.text ?? '') : null;
		if (now) untrack(() => { answers = [...now.answers]; one = now.one; });
	});
	let busy = $state(false);
	let error = $state('');
	let formEl: HTMLFormElement | null = null;
	const holdForm = (node: HTMLFormElement) => {
		formEl = node;
		return { destroy() { if (formEl === node) formEl = null; } };
	};
	const fieldAt = (index: number) => formEl?.querySelectorAll<HTMLInputElement>('input.w-field')[index + 1];
	const keptWhen = $derived(poll?.ends ? new Date(poll.ends).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '');

	const snapshot = (): PollDraft => ({ question, answers: [...answers], one, ends: ends === 'kept' ? 'never' : ends });
	$effect(() => {
		if (!slot) return;
		slot.hold(snapshot);
		slot.save(snapshot());
	});

	function grow(): void {
		if (locked) return;
		if (answers.length < 10 && answers.filter((answer) => answer.trim()).length === answers.length) answers = [...answers, ''];
		if (answers.length > 2) {
			const last = answers.length - 1;
			if (!answers[last].trim() && !answers[last - 1].trim()) answers = answers.slice(0, last);
		}
	}

	function typed(index: number, value: string): void {
		answers = answers.map((answer, i) => (i === index ? value.slice(0, ANSWER_MAX) : answer));
		grow();
	}

	async function next(index: number, event: KeyboardEvent): Promise<void> {
		if (event.key !== 'Enter') return;
		event.preventDefault();
		grow();
		await tick();
		fieldAt(index + 1)?.focus();
	}

	function endValue(): string | null {
		if (ends === 'kept') return poll?.ends ?? null;
		if (ends === 'never') return null;
		return endsAt(ends);
	}

	/** Says why not. */
	const no = (why: NoPoll): void => { error = $_(`poll.${why}`); };
	const gone = (): void => { error = $_('delivery.poll_gone'); };

	async function send(): Promise<void> {
		const typed = pollOf({ question, answers, one }, endValue());
		if (typeof typed === 'string') return no(typed);
		busy = true;
		error = '';
		try {
			const now = editing ? findRow(get(channelMessages), channelId, messageId) : undefined;
			if (editing && !now) return gone();
			const next = filterPoll(now ? lockedTo(now, typed) : typed, votedOn(now?.reactions), (words) => filterOutgoing(words));
			if (next === null) return;
			if (typeof next === 'string') return no(next);
			if (editing) {
				const words = changedWords(now, next);
				if (words === null) return gone();
				if (!(await editMessage(channelId, messageId, words))) return;
			} else {
				const sent = await sendMessage(channelId, asBlock(next), 'text', replyTo ? { replyTo } : {});
				if (!sent.ok) return;
				slot?.clear();
				onsent?.();
			}
			slot?.release();
			onclose();
		} finally {
			busy = false;
		}
	}

	async function endNow(): Promise<void> {
		busy = true;
		try {
			// Only the end changes, so there is nothing for the word filter.
			const now = findRow(get(channelMessages), channelId, messageId);
			const current = pollIn(now?.text ?? '');
			const words = current && changedWords(now, endedNow(current));
			if (!words) return gone();
			if (await editMessage(channelId, messageId, words)) onclose();
		} finally {
			busy = false;
		}
	}

	function close(): void {
		if (slot) {
			slot.save(snapshot());
			slot.release();
		}
		onclose();
	}
</script>

<BaseModal isOpen title={editing ? $_('poll.change') : $_('poll.new')} onClose={close} size="sm" padded>
	<form class="poll-form" use:holdForm onsubmit={(event) => { event.preventDefault(); void send(); }}>
		<label class="poll-form__label" for="poll-question">{$_('poll.question')}</label>
		<input id="poll-question" class="w-field" maxlength={QUESTION_MAX} value={question} oninput={(event) => (question = event.currentTarget.value.slice(0, QUESTION_MAX))} />

		<p class="poll-form__label">{$_('poll.answers')}</p>
		{#each answers as answer, index (index)}
			<input
				class="w-field"
				maxlength={ANSWER_MAX}
				value={answer}
				disabled={locked}
				placeholder={$_('poll.answer_n', { values: { n: index + 1 } })}
				oninput={(event) => typed(index, event.currentTarget.value)}
				onkeydown={(event) => void next(index, event)}
			/>
		{/each}
		{#if locked}<p class="poll-form__why">{$_('delivery.poll_locked')}</p>{/if}

		<Segmented
			label={$_('poll.how_many')}
			options={[{ value: 'one', label: $_('poll.one') }, { value: 'several', label: $_('poll.several') }]}
			value={one ? 'one' : 'several'}
			disabled={locked}
			onchange={(value) => { if (!locked) one = value === 'one'; }}
		/>

		<label class="poll-form__label" for="poll-ends">{$_('poll.ends')}</label>
		<select id="poll-ends" class="w-select" value={ends} onchange={(event) => (ends = event.currentTarget.value as EndsChoice)}>
			{#if editing && poll?.ends}<option value="kept">{$_('poll.ends_kept', { values: { when: keptWhen } })}</option>{/if}
			<option value="never">{$_('poll.ends_never')}</option>
			<option value="hour">{$_('poll.ends_hour')}</option>
			<option value="tomorrow">{$_('poll.ends_tomorrow_choice')}</option>
			<option value="days3">{$_('poll.ends_days3')}</option>
			<option value="week">{$_('poll.ends_week')}</option>
		</select>

		<p class="poll-form__why">{$_('poll.who_sees')}</p>
		{#if error}<p class="poll-form__error" role="alert">{error}</p>{/if}

		<div class="poll-form__acts">
			{#if editing && poll && !(poll.ends && Date.parse(poll.ends) <= Date.now())}
				<button type="button" class="w-btn" disabled={busy} onclick={() => void endNow()}>{$_('poll.end_now')}</button>
			{/if}
			<button type="button" class="w-btn" onclick={close}>{$_('common.cancel')}</button>
			<button type="submit" class="w-btn w-btn--primary" disabled={busy}>{editing ? $_('common.save') : $_('poll.send')}</button>
		</div>
	</form>
</BaseModal>

<style>
	.poll-form { display: grid; gap: 0.45rem; padding-bottom: 20px; }
	.poll-form__label { margin: 0.25rem 0 0; color: var(--w-mute); font-size: calc(12px * var(--w-fs)); }
	.poll-form__why { margin: 0.2rem 0 0; color: var(--w-mute); font-size: calc(12px * var(--w-fs)); }
	.poll-form__error { margin: 0; color: var(--w-danger); }
	.poll-form__acts { display: flex; flex-wrap: wrap; gap: 0.4rem; justify-content: flex-end; margin-top: 0.4rem; }
</style>
