<!-- "When can you?": one look, a few taps, Send. -->
<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import { isMobile } from '$lib/layoutStoreStates';
	import { giveHours, notices, usualWeekOf } from './book';
	import { asUsual, daysOf, isEmpty, unpacked, type Free } from './hours';
	import { now } from './now';
	import { othersIn, type Question } from './question';
	import { withWhom } from './questionWords';
	import WeekToMark from './WeekToMark.svelte';

	let { question, me, onclose }: { question: Question; me: number | null; onclose: () => void } = $props();

	onMount(() => notices.get(question.meetingId)?.());

	const others = $derived(othersIn(question, me));
	const anyOther = $derived(others.some(Boolean));
	const before = untrack(() => (question.mine == null ? null : unpacked(question.mine, question.halves)));
	const guess = untrack(() => before ?? asUsual(usualWeekOf(), question, $now));
	let free = $state.raw<Free>(guess);
	const guessed = $derived(!before && free === guess && guess.some(Boolean));
	/** A thumb takes parts of the day, a mouse paints hours. */
	const byThumb = matchMedia('(pointer: coarse)').matches;
	let how = $state<'field' | 'hour'>(byThumb ? 'field' : 'hour');
	/** Somebody whose day is their night was asked only about their night. */
	let nights = $state(untrack(() => daysOf(question, $now)).some(({ parts: { night } }) => guess.slice(night.from, night.to).some(Boolean))
		|| untrack(() => daysOf(question, $now)).every(({ parts }) => [parts.morning, parts.afternoon, parts.evening].every(isEmpty)));

	/** Kept on the device first: without a signal it goes out later. */
	function send(times: Free): void {
		giveHours(question, times);
		onclose();
	}
</script>

<!-- On a phone the whole screen, so that seven days fit without scrolling. -->
<BaseModal isOpen onClose={onclose} size="md" variant={$isMobile ? 'full-screen' : 'center'} panelClass="hours-sheet" padded title={$_('meet.when_can_you')} closeLabel={$_('common.close')} closeOnScrim={false}>
	<div class="times">
		<p><strong>{question.title}</strong> · {$withWhom(question)}</p>
		<p class="hint">{$_(how === 'hour' && !byThumb ? 'meet.tap_hours' : 'meet.tap_fields')}</p>
		<WeekToMark span={question} {free} {others} named={question.showsNames} {nights} byHour={how === 'hour'} now={$now} onchange={(marks) => (free = marks)} onnights={() => (nights = true)} />
		<p class="hint">{[guessed ? $_('meet.as_last_time') : anyOther ? '' : $_(how === 'hour' ? 'meet.top_day' : 'meet.top_part'), anyOther ? $_(question.showsNames ? 'meet.dots_others' : 'meet.number_others') : ''].filter(Boolean).join(' ')}</p>
		<Segmented label={$_('meet.how_to_mark')} options={[{ value: 'field', label: $_('meet.by_field') }, { value: 'hour', label: $_('meet.by_hour') }]} bind:value={how} />
	</div>
	<div slot="footer" class="w-dialog__foot send">
		<button type="button" class="w-btn w-btn--primary" disabled={!free.some(Boolean)} onclick={() => send(free)}>{$_('meet.send_times')}</button>
		<button type="button" class="w-btn w-btn--quiet" onclick={() => send(free.map(() => false))}>{$_('meet.none_work')}</button>
	</div>
</BaseModal>

<style>
	.times { display:grid; gap:8px; }
	.times > :global(.w-seg) { justify-self:start; }
	:global(.hours-sheet.base-modal--full-screen) { box-sizing:border-box; padding-block:env(safe-area-inset-top) env(safe-area-inset-bottom); }
	p { margin:0; }
	.hint { color:var(--w-mute); font:var(--w-t-small); }
	.send { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
</style>
