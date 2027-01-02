<!--
	The next meeting of a room, as one line on top of it. A press opens the meeting; once it begins, there is the button into the voice room.
	A question that waits for the reader stands there first, and a press goes right to the week to mark.
-->
<script lang="ts">
	import { _, currentLocale } from '$lib/i18n';
	import { channels } from '$lib/socket';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { hopIn } from './join';
	import { answerOf, isNow, isOver, nextOf, whenOf, type Meeting } from './meeting';
	import { now } from './now';
	import { expected, wants, type Question } from './question';

	let { meetings, questions, me, onopen, onmark }: { meetings: Meeting[]; questions: Question[]; me: number | null; onopen: () => void; onmark: (question: Question) => void } = $props();

	const next = $derived(nextOf(meetings, me, $now));
	/** What begins goes before everything; then what somebody waits for; an open question alone is only mentioned. */
	const question = $derived(next && isNow(next, $now) ? undefined : questions.find((one) => wants(one)) ?? (next ? undefined : questions[0]));
	const others = $derived(meetings.filter((meeting) => (question || meeting !== next) && meeting.state === 'on' && !isOver(meeting, $now)).length + questions.filter((one) => one !== question).length);
	const answered = $derived(!question?.mayAnswer ? '' : expected(question) ? $_('meet.n_of_answered', { values: { n: question.answered ?? 0, of: expected(question)! } }) : $_('meet.n_answered', { values: { n: question.answered ?? 0 } }));
	const wanted = $derived(question && wants(question));
	const when = $derived(next && whenOf(next, $now, $currentLocale ?? undefined));
	const begins = $derived(!!next && isNow(next, $now));
	const voice = $derived(next && $channels.find((channel) => channel.id === next.voiceChannelId));
	const mine = $derived(next && answerOf(next, me)?.coming);
	const state = $derived(!next ? '' : next.state === 'cancelled' ? $_('meet.cancelled') : mine === 'yes' ? $_('meet.you_come') : mine === 'maybe' ? $_('meet.you_maybe') : mine === 'no' ? $_('meet.you_cant') : $_('meet.are_you_coming'));
</script>

{#if question}
	<section class="line" aria-label={$_('meet.looking')}>
		<button type="button" class="open" onclick={() => (wanted === 'hours' ? onmark(question) : onopen())}>
			<Icon name="calendar" size={16} />
			<span class="what">{question.title}</span>
			{#if answered}<span class="when">{answered}</span>{/if}
			{#if others}<span class="more">{$_('meet.more', { values: { n: others } })}</span>{/if}
			<span class="mine" class:ask={!!wanted}>{$_(wanted === 'hours' ? 'meet.when_can_you' : wanted === 'pick' ? 'meet.pick_hour' : 'meet.looking')}</span>
		</button>
	</section>
{:else if next && when}
	<section class="line" class:now={begins} data-planned={next.meetingId} aria-label={$_('meet.next')}>
		<button type="button" class="open" onclick={onopen}>
			<Icon name="calendar" size={16} />
			<span class="what" class:struck={next.state === 'cancelled'}>{next.title}</span>
			<span class="when">{when.short}{#if next.state === 'on'}{' · '}{begins && next.startsAtMillis <= $now ? $_('meet.running') : when.away}{/if}</span>
			{#if others}<span class="more">{$_('meet.more', { values: { n: others } })}</span>{/if}
			<span class="mine" class:ask={next.state === 'on' && !mine}>{state}</span>
		</button>
		{#if begins && voice}<button type="button" data-answers="begins" class="w-btn w-btn--primary w-btn--sm" onclick={() => void hopIn(voice.id)}><Icon name="voice" size={14} />{$_('meet.join')}</button>{/if}
	</section>
{/if}

<style>
	.line { position:relative; z-index:1; flex:none; display:flex; align-items:center; gap:8px; box-sizing:border-box; min-height:40px; border-bottom:var(--w-bw) solid var(--w-line); background:var(--w-bg2); font:var(--w-t-ui); }
	.now { background:var(--w-accent-soft); }
	.open { flex:1; display:flex; align-items:center; gap:4px 10px; min-width:0; min-height:40px; padding:4px 16px 4px 32px; border:0; background:none; color:var(--w-mute); font:inherit; text-align:start; cursor:pointer; }
	.line > :global(.w-btn) { margin-inline-end:16px; }
	.open:focus-visible { outline-offset:-2px; }
	.open:hover .what { text-decoration:underline; }
	.open:hover .struck { text-decoration:line-through; }
	.what { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--w-text); font-weight:600; }
	.struck { text-decoration:line-through; color:var(--w-mute); }
	.when, .more, .mine { flex:none; font:var(--w-t-small); }
	.mine { margin-inline-start:auto; }
	.ask { color:var(--w-sig); }
	@media (max-width: 768px) {
		.line, .open { min-height:48px; }
		.line > :global(.w-btn) { margin-inline-end:12px; }
		.open { flex-wrap:wrap; padding-inline:14px 12px; align-content:center; gap:0 8px; }
		.what { flex:1 1 calc(100% - 26px); }
		.when { margin-inline-start:24px; }
		.now .more { display:none; }
	}
</style>
