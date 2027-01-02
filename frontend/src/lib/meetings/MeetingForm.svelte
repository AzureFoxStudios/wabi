<!-- Makes a meeting, or moves and changes one. Whoever knows no hour asks everybody for theirs instead. -->
<script lang="ts">
	import { onDestroy, onMount, untrack } from 'svelte';
	import { _, currentLocale } from '$lib/i18n';
	import { channels } from '$lib/socket';
	import { getAuthToken } from '$lib/authSession';
	import { currentRetentionFromPrivacy } from '$lib/retentionDisplay';
	import { getServerUrl } from '$lib/serverUrl';
	import { showToast } from '$lib/toast';
	import { fetchWithTimeout } from '$lib/api/utils';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import PickList from '$lib/components/ui/PickList.svelte';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import Select from '$lib/components/ui/Select.svelte';
	import { whyNot } from './actions';
	import { askForHours, changeMeeting, createMeeting, lookAgain, MeetingError, peopleToAsk, throwAwayQuestion, type MeetingWords } from './book';
	import { spanOf } from './hours';
	import { fieldsOf, firstGuess, keepLabelOf, keepLike, keepMillisOf, MINUTE, momentOf, whenOf, type Meeting } from './meeting';
	import { goneWords, keepChoices } from './keepWords';
	import { nameOfPerson } from './names';
	import { now } from './now';
	import type { Question } from './question';
	import { daysWords, lengthWords } from './questionWords';

	let { channelId, meeting = null, finds = false, onclose, onearlier, onasked }: { channelId: string; meeting?: Meeting | null; /** This server can look for an hour. */ finds?: boolean; onclose: () => void; onearlier?: () => void; onasked?: (question: Question) => void } = $props();
	const id = $props.id();
	/** The same for every try, so that an answer that got lost makes no second meeting. */
	let operationId = crypto.randomUUID?.() ?? uuid();
	const old = untrack(() => meeting);
	/** What a change starts from. After somebody else's change it is theirs, and what was typed here stays. */
	let from = $state.raw(old);
	const LENGTHS = [30, 60, 120];
	const YEARS = 2;

	let title = $state(old?.title ?? '');
	let note = $state(old?.note ?? '');
	let { date, time } = $state(fieldsOf(old?.startsAtMillis ?? firstGuess(Date.now())));
	let length = $state(old?.lengthMinutes ?? 60);
	const voiceRooms = $derived($channels.filter((channel) => channel.type === 'voice' && !channel.isBreakout));
	/** The voice room of the same name, or the only one there is. Otherwise nobody guesses. */
	let voice = $state(untrack(() => old ? old.voiceChannelId ?? '' : (voiceRooms.find((room) => room.name === $channels.find((channel) => channel.id === channelId)?.name) ?? (voiceRooms.length === 1 ? voiceRooms[0] : undefined))?.id ?? ''));
	let everybody = $state(!old?.askedUserIds.length);
	let asked = $state<number[]>([...(old?.askedUserIds ?? [])]);
	let people = $state<{ id: number; name: string }[] | null>(null);
	let noPeople = $state(false);
	let retention = $state<string | null>(null);
	/** Null: nobody picked, so it stays as it was, or as the room does it. */
	let keepPicked = $state<string | null>(null);
	const unpicked = $derived(old ? keepLabelOf(old.keepMillis) : keepLike(retention));
	const keep = $derived(keepPicked ?? unpicked);
	let saving = $state(false);
	let error = $state('');

	let open = true;
	onDestroy(() => { open = false; });
	async function readPeople(): Promise<void> {
		noPeople = false;
		try { people = await peopleToAsk(channelId); } catch { noPeople = true; }
	}
	onMount(async () => {
		void readPeople();
		const server = getServerUrl();
		try {
			const answer = await fetchWithTimeout(`${server}/api/privacy/channels/${encodeURIComponent(channelId)}`, { headers: { Authorization: `Bearer ${getAuthToken(server) ?? ''}` } });
			if (answer.ok) retention = currentRetentionFromPrivacy(await answer.json(), channelId);
		} catch { /* Then the form does not say how long this room keeps things. */ }
	});
	const nameOf = (one: number) => people?.find((person) => person.id === one)?.name ?? $nameOfPerson(one, false);
	const find = (query: string) => (people ?? []).filter((person) => !asked.includes(person.id) && person.name.toLowerCase().includes(query.trim().toLowerCase())).slice(0, 50).map((person) => ({ id: String(person.id), label: person.name }));

	/** Not touched, it stays the very same moment, also in the hour that comes twice in autumn. */
	const start = $derived.by(() => {
		const was = old && fieldsOf(old.startsAtMillis);
		return was?.date === date && was.time === time ? old!.startsAtMillis : momentOf(date, time);
	});
	const lastDay = fieldsOf(new Date(new Date().getFullYear() + YEARS, new Date().getMonth(), new Date().getDate()).getTime()).date;
	const when = $derived(start === null ? null : whenOf({ startsAtMillis: start, lengthMinutes: length }, $now, $currentLocale ?? undefined));
	const passed = $derived(start !== null && start !== old?.startsAtMillis && start < $now - 5 * MINUTE);
	const moved = $derived(!!old && start !== null && start !== old.startsAtMillis);
	const names = $derived(asked.length > 3 ? $_('meet.n_people', { values: { n: asked.length } }) : new Intl.ListFormat($currentLocale ?? undefined, { type: 'conjunction' }).format(asked.map(nameOf)));
	const fate = $derived(keep === null || start === null ? '' : keep === 'forever' ? $_('meet.stays') : goneWords(start + length * MINUTE + (keepMillisOf(keep) ?? 0), $now, $currentLocale ?? undefined, $_));
	/** Folded until somebody wants it, and open for one that already says more than when. */
	let more = $state(untrack(() => !!old));
	/** Nobody knows the hour yet: which days to ask about instead. */
	let finding = $state(false);
	let days = $state<'next' | 'after' | 'both'>('next');
	const span = $derived(spanOf($now, days === 'after' ? 7 : 0, days === 'both' ? 14 : 7));
	let showsNames = $state(true);
	/** A try whose answer got lost may be there: the other way is something else, with a number of its own. */
	function switchWay(): void { finding = !finding; operationId = uuid(); tried = false; }
	const ready = $derived((finding || (start !== null && !passed)) && (everybody || asked.length > 0) && !saving);
	const lengths = $derived((LENGTHS.includes(length) ? LENGTHS : [...LENGTHS, length]).map((minutes) => ({
		value: minutes,
		label: lengthWords(minutes, $_)
	})));

	async function save(): Promise<void> {
		if (!ready) return;
		saving = true;
		error = '';
		// Nobody has to think of a name to meet.
		const about = { title: title.trim() || $_('meet.no_title'), note: note.trim(), lengthMinutes: length, voiceChannelId: voice || null, askedUserIds: everybody ? [] : asked, ...(keepPicked ? { keepFor: keepPicked } : {}) };
		try {
			if (finding) {
				const asked = await askFor({ ...about, showsNames, firstMillis: span.firstMillis, halves: span.halves });
				// Whoever asks marks first: then the others see something to agree with.
				if (open) { onclose(); onasked?.(asked); }
				return;
			}
			const words = { ...about, startsAtMillis: start! };
			if (from) await changeMeeting(from, words);
			else {
				const made = await createMeeting(channelId, operationId, words);
				// It was there from the first try, whose answer got lost, and something was changed here since.
				if (tried && !says(made, words)) await changeMeeting(made, words);
			}
			if (open) onclose();
		} catch (cause) {
			tried = true;
			const why = await whatNow(cause);
			if (open) error = why; else showToast(why, 'error');
		} finally { saving = false; }
	}
	let tried = false;
	const says = (made: Meeting, words: MeetingWords) => (!words.keepFor || (made.keepMillis ?? null) === keepMillisOf(words.keepFor))
		&& (['title', 'note', 'startsAtMillis', 'lengthMinutes', 'voiceChannelId'] as const).every((one) => made[one] === words[one])
		&& [...made.askedUserIds].sort().join() === [...words.askedUserIds].sort().join();
	async function askFor(words: Parameters<typeof askForHours>[2]): Promise<Question> {
		const made = await askForHours(channelId, operationId, words);
		const same = (['title', 'note', 'lengthMinutes', 'voiceChannelId', 'showsNames', 'firstMillis', 'halves'] as const).every((one) => made[one] === words[one])
			&& [...made.askedUserIds].sort().join() === [...words.askedUserIds].sort().join() && (!words.keepFor || (made.keepMillis ?? null) === keepMillisOf(words.keepFor));
		if (!tried || same) return made;
		// It was there from the first try, and something was changed here since. Nobody has answered that one yet.
		await throwAwayQuestion(made);
		operationId = uuid();
		return askForHours(channelId, operationId, words);
	}
	/** Somebody was faster: the next press goes on from theirs. */
	async function whatNow(cause: unknown): Promise<string> {
		if (!(cause instanceof MeetingError && cause.status === 409 && from)) return whyNot(cause);
		const theirs = await lookAgain(channelId, from.meetingId);
		if (theirs?.state !== 'on' || theirs.revision === from.revision) return whyNot(cause);
		from = theirs;
		return $_('meet.changed_press_again');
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
		<div><label class="w-label" for="{id}-title">{$_('meet.what_for')}</label><input id="{id}-title" class="w-field" maxlength="120" placeholder={$_('meet.no_title')} bind:value={title} /></div>
		{#if finding}
		<div><span class="w-label" id="{id}-days">{$_('meet.which_days')}</span><Segmented labelledby="{id}-days" options={[{ value: 'next', label: $_('meet.next_days') }, { value: 'after', label: $_('meet.week_after') }, { value: 'both', label: $_('meet.both_weeks') }]} bind:value={days} /></div>
		<p class="said" role="status">{daysWords(span, $currentLocale ?? undefined)}</p>
		{:else}
		<div class="row">
			<div><label class="w-label" for="{id}-date">{$_('meet.day')}</label><input id="{id}-date" class="w-field" type="date" max={lastDay} required bind:value={date} /></div>
			<div><label class="w-label" for="{id}-time">{$_('meet.time')}</label><input id="{id}-time" class="w-field" type="time" required bind:value={time} /></div>
		</div>
		<p class="said" role="status">{passed ? $_('meet.passed') : when ? `${when.day} · ${when.time}` : ''}</p>
		{/if}
		{#if !old && finds}<button type="button" class="w-btn w-btn--quiet w-btn--sm other" onclick={switchWay}>{$_(finding ? 'meet.know_hour' : 'meet.find_together')}</button>{/if}
		<div>
			<span class="w-label" id="{id}-who">{$_('meet.who')}</span>
			<Segmented labelledby="{id}-who" value={everybody ? 'all' : 'some'} options={[{ value: 'all', label: $_('meet.everybody') }, { value: 'some', label: $_('meet.some') }]} onchange={(value) => (everybody = value === 'all')} />
			{#if everybody}<p class="hint under">{$_('meet.rings_nobody')}</p>
			{:else}
				<PickList label={$_('meet.some')} picked={asked.map((one) => ({ id: String(one), label: nameOf(one) }))} {find} placeholder={$_('meet.find_people')} emptyText={$_(people === null && !noPeople ? 'common.loading' : 'meet.nobody_yet')} noneText={() => $_(people ? 'meet.not_here' : noPeople ? 'meet.no_people' : 'common.loading')}
					onpick={(one) => { if (asked.length < 50) asked = [...asked, Number(one)]; }} ondrop={(one) => (asked = asked.filter((other) => String(other) !== one))} />
				{#if noPeople}<Notice tone="warn" title={$_('meet.no_people')} onretry={() => void readPeople()} />{/if}
			{/if}
		</div>
		<details bind:open={more}>
			<summary>{$_('meet.more_choices')}</summary>
			<div class="folded">
				<div><span class="w-label" id="{id}-long">{$_('meet.how_long')}</span><Segmented labelledby="{id}-long" options={lengths} bind:value={length} /></div>
				{#if finding}
					<div><span class="w-label" id="{id}-names">{$_('meet.who_sees')}</span><Segmented labelledby="{id}-names" value={showsNames ? 'names' : 'number'} options={[{ value: 'names', label: $_('meet.sees_names') }, { value: 'number', label: $_('meet.sees_number') }]} onchange={(value) => (showsNames = value === 'names')} />
						{#if !showsNames && !everybody && asked.length < 2}<p class="hint under">{$_('meet.two_see_all')}</p>{/if}</div>
				{/if}
				{#if voiceRooms.length}
					<div class="where"><span class="w-label">{$_('meet.where')}</span><Select ariaLabel={$_('meet.where')} heading={$_('meet.where')} options={[...voiceRooms.map((room) => ({ value: room.id, label: room.name, icon: 'voice' as const })), { value: '', label: $_('meet.no_voice') }]} bind:value={voice} /></div>
				{/if}
				<div><label class="w-label" for="{id}-note">{$_('meet.note')}</label><textarea id="{id}-note" class="w-field" rows="2" maxlength="2000" bind:value={note}></textarea></div>
				<div><span class="w-label">{$_('meet.keep_for')}</span><Select ariaLabel={$_('meet.keep_for')} heading={$_('meet.keep_for')} placeholder={$_('meet.as_room')} options={keepChoices(unpicked ?? 'forever', $_)} value={keep ?? ''} onchange={(label) => (keepPicked = label === unpicked ? null : label)} /></div>
			</div>
		</details>
		<p class="hint">{finding ? $_('meet.find_how') : [$_('meet.own_clock'), moved ? $_('meet.asks_again') : ''].filter(Boolean).join(' ')}</p>
		{#if fate && !finding}<p class="hint">{fate}</p>{/if}
		{#if error}<Notice title={error} />{/if}
		<footer>
			<button type="submit" class="w-btn w-btn--primary" disabled={!ready} aria-busy={saving}>{old ? $_(moved ? 'meet.move' : 'meet.save') : everybody ? $_('meet.ask_all') : !asked.length ? $_('meet.ask') : $_('meet.ask_names', { values: { names } })}</button>
			<button type="button" class="w-btn w-btn--quiet" disabled={saving} onclick={onclose}>{$_('common.cancel')}</button>
			{#if !old && onearlier && !title && !note && !asked.length}<button type="button" class="w-btn w-btn--quiet earlier" disabled={saving} onclick={onearlier}>{$_('meet.earlier')}</button>{/if}
		</footer>
	</form>
</BaseModal>

<style>
	form { display:flex; flex-direction:column; gap:14px; padding-top:4px; }
	form div:not(.row, .folded) { display:flex; flex-direction:column; align-items:stretch; min-width:0; }
	form div > :global(:is(.w-seg, .w-select)) { align-self:flex-start; max-width:100%; }
	.folded { display:flex; flex-direction:column; gap:14px; padding-top:12px; }
	summary { width:fit-content; min-height:28px; color:var(--w-mute); cursor:pointer; }
	.other { align-self:flex-start; margin-top:-8px; }
	.earlier { margin-inline-start:auto; }
	.row { display:flex; flex-wrap:wrap; gap:14px; }
	.row input { min-width:8.5rem; }
	textarea { font:var(--w-t-ui); }
	p { margin:0; }
	.said { min-height:1.4em; color:var(--w-text); font-weight:600; }
	.hint { color:var(--w-mute); font:var(--w-t-small); }
	.under, form div > :global(.pick) { margin-top:6px; }
	footer { display:flex; flex-wrap:wrap; gap:8px; }
	footer .w-btn { max-width:100%; }
</style>
