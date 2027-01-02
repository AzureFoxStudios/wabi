<!-- "When can you?": one look, a few taps, Send. -->
<script lang="ts">
	import { untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import { giveHours, usualWeekOf } from './book';
	import { asUsual, daysOf, isEmpty, unpacked, type Free } from './hours';
	import { now } from './now';
	import { othersIn, type Question } from './question';
	import { withWhom } from './questionWords';
	import WeekToMark from './WeekToMark.svelte';

	let { question, me, onclose }: { question: Question; me: number | null; onclose: () => void } = $props();

	const others = $derived(othersIn(question, me));
	const anyOther = $derived(others.some(Boolean));
	const before = untrack(() => (question.mine == null ? null : unpacked(question.mine, question.halves)));
	const guess = untrack(() => before ?? asUsual(usualWeekOf(), question, $now));
	let free = $state.raw<Free>(guess);
	const guessed = $derived(!before && free === guess && guess.some(Boolean));
	/** A thumb takes whole fields, a mouse paints. */
	let how = $state<'field' | 'hour'>(matchMedia('(pointer: coarse)').matches ? 'field' : 'hour');
	/** Somebody whose day is their night was asked only about their night. */
	let nights = $state(untrack(() => daysOf(question, $now)).some(({ parts: { night } }) => guess.slice(night.from, night.to).some(Boolean))
		|| untrack(() => daysOf(question, $now)).every(({ parts }) => [parts.morning, parts.afternoon, parts.evening].every(isEmpty)));

	/** Kept on the device first: without a signal it goes out later. */
	function send(times: Free): void {
		giveHours(question, times);
		onclose();
	}
</script>

<BaseModal isOpen onClose={onclose} size="md" padded title={$_('meet.when_can_you')} closeLabel={$_('common.close')} closeOnScrim={false}>
	<div class="times">
		<p><strong>{question.title}</strong> · {$withWhom(question)}</p>
		<WeekToMark span={question} {free} {others} named={question.showsNames} {nights} byHour={how === 'hour'} now={$now} onchange={(marks) => (free = marks)} />
		<p class="hint">{[guessed ? $_('meet.as_last_time') : '', $_(how === 'hour' ? 'meet.tap_hours' : 'meet.tap_fields'), anyOther ? $_(question.showsNames ? 'meet.dots_others' : 'meet.number_others') : ''].filter(Boolean).join(' ')}</p>
		<div class="how">
			<Segmented label={$_('meet.how_to_mark')} options={[{ value: 'field', label: $_('meet.by_field') }, { value: 'hour', label: $_('meet.by_hour') }]} bind:value={how} />
			{#if !nights}<button type="button" class="w-btn w-btn--quiet" onclick={() => (nights = true)}>{$_('meet.nights_too')}</button>{/if}
		</div>
	</div>
	<div slot="footer" class="w-dialog__foot send">
		<button type="button" class="w-btn w-btn--primary" disabled={!free.some(Boolean)} onclick={() => send(free)}>{$_('meet.send_times')}</button>
		<button type="button" class="w-btn w-btn--quiet" onclick={() => send(free.map(() => false))}>{$_('meet.none_work')}</button>
	</div>
</BaseModal>

<style>
	.times { display:grid; gap:12px; }
	p { margin:0; }
	.hint { color:var(--w-mute); font:var(--w-t-small); }
	.how, .send { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
</style>
