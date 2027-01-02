<!-- "When can you?" in a room: who looks for an hour, who has answered, and which hours fit. Whoever asked takes one of them with one press. -->
<script lang="ts">
	import { _, currentLocale } from '$lib/i18n';
	import { connected } from '$lib/socketConnectionState';
	import { showToast } from '$lib/toast';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Select from '$lib/components/ui/Select.svelte';
	import { askAndThrowAwayQuestion, whyNot } from './actions';
	import { meetingBook, notices, takeHour } from './book';
	import { momentOfHalf, type Offer } from './hours';
	import { whenOf } from './meeting';
	import { nameOfPerson } from './names';
	import { now } from './now';
	import { allAnswered, expected, offersFor, type Question } from './question';
	import { daysWords, listOf, withWhom } from './questionWords';

	let { question, me, onmark }: { question: Question; me: number | null; onmark: () => void } = $props();
	const id = $props.id();
	const AT_FIRST = 3;
	const MOST = 12;

	const locale = $derived($currentLocale ?? undefined);
	const offers = $derived(question.mayAnswer ? offersFor(question, $now).slice(0, MOST) : []);
	let all = $state(false);
	const shown = $derived(all ? offers : offers.slice(0, AT_FIRST));
	const total = $derived(expected(question));
	const waitsFor = $derived((question.waitsFor ?? []).filter((one) => one !== me));
	const waits = $derived(!!$meetingBook.given[question.meetingId] && !$connected);

	const whenIs = (half: number) => whenOf({ startsAtMillis: momentOfHalf(question, half), lengthMinutes: question.lengthMinutes }, $now, locale);
	const clock = (half: number) => new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(momentOfHalf(question, half));
	const names = (ids: number[]) => $listOf(ids.map((one) => $nameOfPerson(one)));
	const who = (offer: Offer) => (question.missing === 0 && offer.howMany >= (total ?? Infinity) ? $_('meet.all_can') : offer.userIds.length && offer.userIds.length <= 6 ? names(offer.userIds) : $_('meet.n_can', { values: { n: offer.howMany, of: question.answered ?? 0 } }));

	/** Neighbouring hours are one line; which of them it is, whoever asked picks there. */
	let later = $state<Record<number, string>>({});
	const startOf = (offer: Offer) => { const half = Number(later[offer.first] ?? offer.first); return half <= offer.last ? half : offer.first; };
	let taking = $state(false);
	async function take(offer: Offer): Promise<void> {
		taking = true;
		try { await takeHour(question, momentOfHalf(question, startOf(offer))); notices.get(question.meetingId)?.(); }
		catch (error) { showToast(whyNot(error), 'error'); }
		finally { taking = false; }
	}
</script>

<article class="meeting question" data-planned={question.meetingId} aria-labelledby="{id}-title">
	<header>
		<Icon name="calendar" size={16} />
		<h3 id="{id}-title">{question.title}</h3>
		{#if question.mayThrowAway}<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('meet.throw_away')} title={$_('meet.throw_away')} onclick={() => void askAndThrowAwayQuestion(question)}><Icon name="trash" size={16} /></button>{/if}
	</header>
	<p class="what">{$withWhom(question)} · {daysWords(question, locale)}</p>
	{#if question.note}<p class="note">{question.note}</p>{/if}
	{#if question.mayAnswer}
		<div class="mine">
			<button type="button" data-answers={question.mayTake && offers.length ? 'when' : 'when all_answered'} class="w-btn w-btn--sm" class:w-btn--primary={question.mine == null} onclick={onmark}>{$_(question.mine == null ? 'meet.say_when' : 'meet.change_times')}</button>
			<span class="small">{total ? $_('meet.n_of_answered', { values: { n: question.answered ?? 0, of: total } }) : $_('meet.n_answered', { values: { n: question.answered ?? 0 } })}</span>
		</div>
		<p class="small waits" role="status">{waits ? $_('meet.waits') : ''}</p>
		{#if waitsFor.length && question.answered}<p class="small">{$_('meet.waits_for', { values: { names: names(waitsFor) } })}</p>{/if}
		{#if shown.length}
			<h4>{$_(question.mayTake ? 'meet.pick_hour' : 'meet.hours_that_fit')}</h4>
			<ul>
				{#each shown as offer (offer.first)}
					{@const when = whenIs(startOf(offer))}
					<li>
						<div>
							<strong>{when.day} · {when.time}</strong>
							<span class="small">{who(offer)}{#if offer.awkwardFor.length}{' · '}{$_('meet.night_for', { values: { names: names(offer.awkwardFor) } })}{/if}{#if offer.last > offer.first && !question.mayTake}{' · '}{$_('meet.or_up_to', { values: { time: clock(offer.last) } })}{/if}</span>
						</div>
						{#if question.mayTake}
							{#if offer.last > offer.first}<Select ariaLabel={$_('meet.begins_at')} heading={$_('meet.begins_at')} controlled options={Array.from({ length: offer.last - offer.first + 1 }, (_, n) => ({ value: String(offer.first + n), label: clock(offer.first + n) }))} value={String(startOf(offer))} onchange={(half) => (later[offer.first] = half)} />{/if}
							<button type="button" data-answers="all_answered" class="w-btn w-btn--sm" disabled={taking} aria-label={$_('meet.take_this', { values: { when: `${when.day}, ${when.time}` } })} onclick={() => void take(offer)}>{$_('meet.take')}</button>
						{/if}
					</li>
				{/each}
			</ul>
			{#if offers.length > shown.length}<button type="button" class="w-btn w-btn--sm w-btn--quiet more" onclick={() => (all = true)}>{$_('meet.more', { values: { n: offers.length - shown.length } })}</button>{/if}
		{:else if allAnswered(question) || (question.answered ?? 0) > 1}<p class="small">{$_('meet.nothing_fits')}</p>{/if}
	{/if}
</article>

<style>
	.meeting { box-sizing:border-box; display:flex; flex-direction:column; gap:8px; max-width:34rem; padding:12px 14px 14px; border:var(--w-bw) dashed var(--w-line-strong); border-radius:var(--radius-md); background:var(--w-bg2); color:var(--w-text); font:var(--w-t-ui); overflow-wrap:anywhere; }
	header { display:flex; align-items:center; gap:8px; min-height:28px; color:var(--w-mute); }
	h3 { flex:1; min-width:0; margin:0; color:var(--w-text); font:var(--w-t-heading); }
	h4 { margin:4px 0 0; font:var(--w-t-ui); font-weight:600; }
	p { margin:0; line-height:inherit; }
	.small { color:var(--w-mute); font:var(--w-t-small); }
	/* Stays in the page while empty, or a screen reader would not hear the words come in. */
	.waits:empty { margin-top:-8px; }
	.note { color:var(--w-mute); white-space:pre-line; }
	.mine { display:flex; flex-wrap:wrap; align-items:center; gap:8px 12px; }
	ul { display:grid; gap:6px; margin:0; padding:0; list-style:none; }
	li { display:flex; flex-wrap:wrap; align-items:center; gap:6px 8px; padding:8px 10px; border:var(--w-bw) solid var(--w-line); border-radius:var(--w-r2, 6px); }
	li div { flex:1 1 12rem; display:grid; min-width:0; }
	.more { align-self:flex-start; }
</style>
