<!-- "When can you?": one look, a few taps, Send. -->
<script lang="ts">
	import { onDestroy, untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import { showToast } from '$lib/toast';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import { whyNot } from './actions';
	import { asUsual, daysOf, isEmpty, usualWeek, type Free, type Span } from './hours';
	import { now } from './now';
	import WeekToMark from './WeekToMark.svelte';

	let { title, about, span, mine = null, others = [], named = true, send, onclose }: {
		title: string;
		/** "An hour with Ana and Nok" */
		about: string;
		span: Span;
		/** What was sent before. Null: nothing yet. */
		mine?: Free | null;
		others?: readonly number[];
		named?: boolean;
		send: (free: Free) => Promise<void>;
		onclose: () => void;
	} = $props();

	const USUAL = 'wabi_usual_week';
	function usual(): string | null {
		try { return localStorage.getItem(USUAL); } catch { return null; }
	}
	const guess = untrack(() => (mine ? null : asUsual(usual(), span, $now)));
	let free = $state.raw<Free>(untrack(() => mine ?? guess ?? []));
	let touched = $state(false);
	const guessed = !!guess?.some(Boolean);
	/** A thumb takes whole fields, a mouse paints. */
	let how = $state<'field' | 'hour'>(matchMedia('(pointer: coarse)').matches ? 'field' : 'hour');
	/** Somebody whose day is their night was asked only about their night. */
	let nights = $state(untrack(() => inNights(free) || daysOf(span, $now).every((day) => (['morning', 'afternoon', 'evening'] as const).every((part) => isEmpty(day.parts[part])))));
	function inNights(marks: Free): boolean {
		return daysOf(span, $now).some(({ parts: { night } }) => marks.slice(night.from, night.to).some(Boolean));
	}
	let sending = $state(false);
	let error = $state('');
	let open = true;
	onDestroy(() => { open = false; });

	async function sendOff(times: Free): Promise<void> {
		sending = true;
		error = '';
		try {
			await send(times);
			// "None of these" says something about this week, not about how it usually is.
			try { if (times.some(Boolean)) localStorage.setItem(USUAL, usualWeek(times, span, usual())); } catch { /* Then the next time begins empty. */ }
			if (open) onclose();
		} catch (cause) {
			if (open) error = whyNot(cause); else showToast(whyNot(cause), 'error');
		} finally { sending = false; }
	}
</script>

<BaseModal isOpen onClose={onclose} size="md" padded title={$_('meet.when_can_you')} closeLabel={$_('common.close')} closeOnScrim={false}>
	<div class="times">
		<p><strong>{title}</strong> · {about}</p>
		<WeekToMark {span} {free} {others} {named} {nights} byHour={how === 'hour'} now={$now} onchange={(marks) => { free = marks; touched = true; }} />
		<p class="hint">{[guessed && !touched ? $_('meet.as_last_time') : '', $_(how === 'hour' ? 'meet.tap_hours' : 'meet.tap_fields'), others.some(Boolean) ? $_(named ? 'meet.dots_others' : 'meet.number_others') : ''].filter(Boolean).join(' ')}</p>
		<div class="how">
			<Segmented label={$_('meet.how_to_mark')} options={[{ value: 'field', label: $_('meet.by_field') }, { value: 'hour', label: $_('meet.by_hour') }]} bind:value={how} />
			{#if !nights}<button type="button" class="w-btn w-btn--quiet" onclick={() => (nights = true)}>{$_('meet.nights_too')}</button>{/if}
		</div>
		{#if error}<Notice title={error} />{/if}
	</div>
	<div slot="footer" class="w-dialog__foot send">
		<button type="button" class="w-btn w-btn--primary" disabled={sending || !free.some(Boolean)} aria-busy={sending} onclick={() => void sendOff(free)}>{$_('meet.send_times')}</button>
		<button type="button" class="w-btn w-btn--quiet" disabled={sending} onclick={() => void sendOff(free.map(() => false))}>{$_('meet.none_work')}</button>
	</div>
</BaseModal>

<style>
	.times { display:grid; gap:12px; }
	p { margin:0; }
	.hint { color:var(--w-mute); font:var(--w-t-small); }
	.how, .send { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
</style>
