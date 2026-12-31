<!-- Makes a meeting, or moves and changes one. -->
<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { _, currentLocale } from '$lib/i18n';
	import { channels } from '$lib/socket';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import PickList from '$lib/components/ui/PickList.svelte';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import Select from '$lib/components/ui/Select.svelte';
	import { whyNot } from './actions';
	import { changeMeeting, createMeeting, lookAgain, MeetingError, peopleToAsk } from './book';
	import { fieldsOf, firstGuess, MINUTE, momentOf, whenOf, type Meeting } from './meeting';
	import { nameOfPerson } from './names';
	import { now } from './now';

	let { channelId, meeting = null, onclose }: { channelId: string; meeting?: Meeting | null; onclose: () => void } = $props();
	const id = $props.id();
	/** The same for every try, so that an answer that got lost makes no second meeting. */
	const operationId = crypto.randomUUID?.() ?? uuid();
	const old = untrack(() => meeting);
	const LENGTHS = [30, 60, 120];

	let title = $state(old?.title ?? '');
	let note = $state(old?.note ?? '');
	let { date, time } = $state(fieldsOf(old?.startsAtMillis ?? firstGuess(Date.now())));
	let length = $state(old?.lengthMinutes ?? 60);
	const voiceRooms = $derived($channels.filter((channel) => channel.type === 'voice' && !channel.isBreakout));
	/** The voice room of the same name, or the only one there is. */
	let voice = $state(untrack(() => old ? old.voiceChannelId ?? '' : (voiceRooms.find((room) => room.name === $channels.find((channel) => channel.id === channelId)?.name) ?? voiceRooms[0])?.id ?? ''));
	let everybody = $state(!old?.askedUserIds.length);
	let asked = $state<number[]>([...(old?.askedUserIds ?? [])]);
	let people = $state<{ id: number; name: string }[] | null>(null);
	let saving = $state(false);
	let error = $state('');

	onMount(async () => {
		try { people = await peopleToAsk(channelId); } catch { people = []; }
	});
	const nameOf = (one: number) => people?.find((person) => person.id === one)?.name ?? $nameOfPerson(one, false);
	const find = (query: string) => (people ?? []).filter((person) => !asked.includes(person.id) && person.name.toLowerCase().includes(query.trim().toLowerCase())).slice(0, 50).map((person) => ({ id: String(person.id), label: person.name }));

	const start = $derived(momentOf(date, time));
	const when = $derived(start === null ? null : whenOf({ startsAtMillis: start, lengthMinutes: length }, $now, $currentLocale ?? undefined));
	const passed = $derived(start !== null && start !== old?.startsAtMillis && start < $now - 5 * MINUTE);
	const moved = $derived(!!old && start !== null && start !== old.startsAtMillis);
	const names = $derived(new Intl.ListFormat($currentLocale ?? undefined, { type: 'conjunction' }).format(asked.map(nameOf)));
	const forgets = $derived(Boolean($channels.find((channel) => channel.id === channelId)?.autoDeleteAfter));
	const ready = $derived(!!title.trim() && start !== null && !passed && (everybody || asked.length > 0) && !saving);
	const lengths = $derived((LENGTHS.includes(length) ? LENGTHS : [...LENGTHS, length]).map((minutes) => ({
		value: minutes,
		label: minutes < 60 ? $_('meet.minutes', { values: { n: minutes } }) : minutes === 60 ? $_('meet.one_hour') : $_('meet.hours', { values: { n: Math.round(minutes / 6) / 10 } })
	})));

	async function save(): Promise<void> {
		if (!ready || start === null) return;
		saving = true;
		error = '';
		const words = { title: title.trim(), note: note.trim(), startsAtMillis: start, lengthMinutes: length, voiceChannelId: voice || null, askedUserIds: everybody ? [] : asked };
		try {
			if (old) await changeMeeting(old, words); else await createMeeting(channelId, operationId, words);
			onclose();
		} catch (cause) {
			error = whyNot(cause);
			if (cause instanceof MeetingError && cause.status === 409) void lookAgain(channelId);
		} finally { saving = false; }
	}
	/** Browsers have `randomUUID` only on https; a home network runs on plain http. */
	function uuid(): string {
		const bytes = crypto.getRandomValues(new Uint8Array(16));
		bytes[6] = (bytes[6] & 0x0f) | 0x40;
		bytes[8] = (bytes[8] & 0x3f) | 0x80;
		return Array.from(bytes, (byte, at) => ([4, 6, 8, 10].includes(at) ? '-' : '') + byte.toString(16).padStart(2, '0')).join('');
	}
</script>

<BaseModal isOpen onClose={onclose} size="md" padded title={$_(old ? 'meet.change_title' : 'meet.make')} closeLabel={$_('common.close')} initialFocus="input" closeOnScrim={false}>
	<form onsubmit={(event) => { event.preventDefault(); void save(); }}>
		<div><label class="w-label" for="{id}-title">{$_('meet.what_for')}</label><input id="{id}-title" class="w-field" maxlength="120" required bind:value={title} /></div>
		<div class="row">
			<div><label class="w-label" for="{id}-date">{$_('meet.day')}</label><input id="{id}-date" class="w-field" type="date" required bind:value={date} /></div>
			<div><label class="w-label" for="{id}-time">{$_('meet.time')}</label><input id="{id}-time" class="w-field" type="time" required bind:value={time} /></div>
			<div><span class="w-label" id="{id}-long">{$_('meet.how_long')}</span><Segmented labelledby="{id}-long" options={lengths} bind:value={length} /></div>
		</div>
		<p class="said" role="status">{passed ? $_('meet.passed') : when ? `${when.day} · ${when.time}` : ''}</p>
		{#if voiceRooms.length}
			<div class="where"><span class="w-label">{$_('meet.where')}</span><Select ariaLabel={$_('meet.where')} heading={$_('meet.where')} options={[...voiceRooms.map((room) => ({ value: room.id, label: room.name, icon: 'voice' as const })), { value: '', label: $_('meet.no_voice') }]} bind:value={voice} /></div>
		{/if}
		<div>
			<span class="w-label" id="{id}-who">{$_('meet.who')}</span>
			<Segmented labelledby="{id}-who" value={everybody ? 'all' : 'some'} options={[{ value: 'all', label: $_('meet.everybody') }, { value: 'some', label: $_('meet.some') }]} onchange={(value) => (everybody = value === 'all')} />
			{#if !everybody}
				<PickList label={$_('meet.some')} picked={asked.map((one) => ({ id: String(one), label: nameOf(one) }))} {find} placeholder={$_('meet.find_people')} emptyText={$_(people === null ? 'common.loading' : 'meet.nobody_yet')} noneText={() => $_('meet.not_here')}
					onpick={(one) => { if (asked.length < 50) asked = [...asked, Number(one)]; }} ondrop={(one) => (asked = asked.filter((other) => String(other) !== one))} />
			{/if}
		</div>
		<div><label class="w-label" for="{id}-note">{$_('meet.note')}</label><textarea id="{id}-note" class="w-field" rows="2" maxlength="2000" bind:value={note}></textarea></div>
		<p class="hint">{$_('meet.own_clock')}{#if moved} {$_('meet.asks_again')}{/if}{#if forgets && !old} {$_('meet.stays')}{/if}</p>
		{#if error}<Notice title={error} />{/if}
		<footer>
			<button type="submit" class="w-btn w-btn--primary" disabled={!ready} aria-busy={saving}>{old ? $_(moved ? 'meet.move' : 'meet.save') : everybody || !asked.length ? $_('meet.ask_all') : $_('meet.ask_names', { values: { names } })}</button>
			<button type="button" class="w-btn w-btn--quiet" disabled={saving} onclick={onclose}>{$_('common.cancel')}</button>
		</footer>
	</form>
</BaseModal>

<style>
	form { display:flex; flex-direction:column; gap:14px; padding-top:4px; }
	form div:not(.row) { display:flex; flex-direction:column; align-items:stretch; min-width:0; }
	form div > :global(:is(.w-seg, .w-select)) { align-self:flex-start; max-width:100%; }
	.row { display:flex; flex-wrap:wrap; gap:14px; }
	.row input { min-width:8.5rem; }
	textarea { font:var(--w-t-ui); }
	p { margin:0; }
	.said { min-height:1.4em; color:var(--w-text); font-weight:600; }
	.hint { color:var(--w-mute); font:var(--w-t-small); }
	footer { display:flex; flex-wrap:wrap; gap:8px; }
	footer .w-btn { max-width:100%; }
</style>
