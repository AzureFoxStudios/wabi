<script lang="ts">
	import { tick, untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import { sendMessage } from '$lib/socket';
	import { editMessage } from '$lib/messageEdits';
	import { asBlock, ANSWER_MAX, QUESTION_MAX, endedNow, endsAt, readPoll, type Poll, type PollEnds } from './block';
	import { pollDrafts, type PollDraft } from './drafts';

	let {
		channelId,
		poll = null,
		messageId = '',
		locked = false,
		replyTo = '',
		onclose
	}: {
		channelId: string;
		poll?: Poll | null;
		messageId?: string;
		locked?: boolean;
		replyTo?: string;
		onclose: () => void;
	} = $props();

	const editing = Boolean(messageId);
	const slot = untrack(() => (editing ? null : pollDrafts.open(channelId, () => true, 'form')));
	const kept = slot?.initial;
	let question = $state(untrack(() => poll?.question ?? kept?.question ?? ''));
	let answers = $state(untrack(() => (poll ? [...poll.answers] : kept?.answers?.length ? [...kept.answers] : ['', ''])));
	let one = $state(untrack(() => (poll ? poll.one : kept?.one !== false)));
	let ends = $state<PollEnds>(untrack(() => kept?.ends ?? 'never'));
	let busy = $state(false);
	let error = $state('');
	let formEl: HTMLFormElement | null = null;
	const holdForm = (node: HTMLFormElement) => {
		formEl = node;
		return { destroy() { if (formEl === node) formEl = null; } };
	};
	const fieldAt = (index: number) => formEl?.querySelectorAll<HTMLInputElement>('input.w-field')[index + 1];

	const snapshot = (): PollDraft => ({ question, answers: [...answers], one, ends });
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

	function ready(): Poll | null {
		const filled = answers.map((answer) => answer.trim()).filter(Boolean);
		const end = ends === 'never' ? (editing && poll?.ends ? poll.ends : null) : endsAt(ends);
		return readPoll([question.trim(), ...filled.map((answer) => `- ${answer}`), one ? 'one answer' : 'several answers', end ? `ends: ${end}` : ''].filter(Boolean).join('\n'));
	}

	async function send(): Promise<void> {
		const nextPoll = ready();
		if (!nextPoll) {
			error = $_('poll.need_answers');
			return;
		}
		busy = true;
		error = '';
		try {
			if (editing && messageId) {
				const keptPoll = locked && poll ? { ...nextPoll, answers: poll.answers, one: poll.one } : nextPoll;
				if (!(await editMessage(channelId, messageId, asBlock(keptPoll)))) return;
			} else {
				const sent = await sendMessage(channelId, asBlock(nextPoll), 'text', replyTo ? { replyTo } : {});
				if (!sent.ok) return;
				slot?.clear();
			}
			slot?.release();
			onclose();
		} finally {
			busy = false;
		}
	}

	async function endNow(): Promise<void> {
		if (!poll || !messageId) return;
		busy = true;
		try {
			if (await editMessage(channelId, messageId, asBlock(endedNow(poll)))) {
				slot?.release();
				onclose();
			}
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

<BaseModal isOpen title={editing ? $_('poll.change') : $_('poll.new')} onClose={close} size="sm">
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
		{#if locked}<p class="poll-form__why">{$_('poll.locked')}</p>{/if}

		<Segmented
			label={$_('poll.how_many')}
			options={[{ value: 'one', label: $_('poll.one') }, { value: 'several', label: $_('poll.several') }]}
			value={one ? 'one' : 'several'}
			disabled={locked}
			onchange={(value) => { if (!locked) one = value === 'one'; }}
		/>

		<label class="poll-form__label" for="poll-ends">{$_('poll.ends')}</label>
		<select id="poll-ends" class="w-select" value={ends} onchange={(event) => (ends = event.currentTarget.value as PollEnds)}>
			<option value="never">{$_('poll.ends_never')}</option>
			<option value="hour">{$_('poll.ends_hour')}</option>
			<option value="tomorrow">{$_('poll.ends_tomorrow_choice')}</option>
			<option value="days3">{$_('poll.ends_days3')}</option>
			<option value="week">{$_('poll.ends_week')}</option>
		</select>

		<p class="poll-form__why">{$_('poll.who_sees')}</p>
		{#if error}<p class="poll-form__error" role="alert">{error}</p>{/if}

		<div class="poll-form__acts">
			{#if editing && poll && !poll.ends}
				<button type="button" class="w-btn" disabled={busy} onclick={() => void endNow()}>{$_('poll.end_now')}</button>
			{/if}
			<button type="button" class="w-btn" onclick={close}>{$_('common.cancel')}</button>
			<button type="submit" class="w-btn w-btn--primary" disabled={busy}>{editing ? $_('common.save') : $_('poll.send')}</button>
		</div>
	</form>
</BaseModal>

<style>
	.poll-form { display: grid; gap: 0.45rem; min-width: min(22rem, 86vw); }
	.poll-form__label { margin: 0.25rem 0 0; color: var(--w-mute); font-size: calc(12px * var(--w-fs)); }
	.poll-form__why { margin: 0.2rem 0 0; color: var(--w-mute); font-size: calc(12px * var(--w-fs)); }
	.poll-form__error { margin: 0; color: var(--w-danger); }
	.poll-form__acts { display: flex; flex-wrap: wrap; gap: 0.4rem; justify-content: flex-end; margin-top: 0.4rem; }
</style>
