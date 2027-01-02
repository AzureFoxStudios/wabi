<!-- Another name, more time or more places for a link that is out already. The link stays the same. -->
<script lang="ts">
	import { untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import { PEOPLE, TIMES, type Change, type Invitation, type People, type Time } from '$lib/invitations';
	import InvitationPick from './InvitationPick.svelte';

	let { one, busy, onsave, oncancel }: { one: Invitation; busy: boolean; onsave: (change: Change) => void; oncancel: () => void } = $props();

	const uid = $props.id();
	const ranOut = untrack(() => one.state === 'ran_out' || (one.left !== null && one.left <= 0));
	const full = untrack(() => one.places !== null && one.used >= one.places);
	let whom = $state(untrack(() => one.whom));
	// An ended one is opened to let somebody in again, so what it lacks is picked already.
	let time = $state<Time | ''>(ranOut ? '168' : '');
	let people = $state<People | ''>(full ? '1' : '');

	const timeOptions = $derived([...(ranOut ? [] : [{ value: '', label: $_('invitations.keep') }]), ...TIMES.map((value) => ({ value, label: $_(value === 'forever' ? 'invitations.time_forever' : 'invitations.from_now', { values: { time: $_(`invitations.time_${value}`) } }) }))]);
	/** It says how many may still come in from now on, so it can become fewer too. */
	const asItIs = $derived($_('invitations.as_it_is', { values: { now: one.places === null ? $_('invitations.no_limit') : String(one.places - one.used) } }));
	const peopleOptions = $derived([...(full ? [] : [{ value: '', label: asItIs }]), ...PEOPLE.map((value) => ({ value, label: $_(value === 'all' ? 'invitations.no_limit' : 'invitations.people', { values: { count: Number(value) || 0 } }) }))]);

	function save(event: SubmitEvent) {
		event.preventDefault();
		onsave({ ...(whom.trim() === one.whom ? {} : { whom }), time, people });
	}
</script>

<form onsubmit={save}>
	<div class="wide"><label class="w-label" for="{uid}-whom">{$_('invitations.whom')}</label><input class="w-field" id="{uid}-whom" bind:value={whom} maxlength="80" autocomplete="off" disabled={busy} /></div>
	<InvitationPick id="{uid}-time" label={$_('invitations.how_long')} kind="days" options={timeOptions} bind:value={time} disabled={busy} />
	<InvitationPick id="{uid}-people" label={$_('invitations.still_in')} kind="people" options={peopleOptions} bind:value={people} disabled={busy} />
	<div class="buttons">
		<button class="w-btn w-btn--sm w-btn--primary" disabled={busy}>{$_('common.save')}</button>
		<button type="button" class="w-btn w-btn--sm w-btn--quiet" disabled={busy} onclick={oncancel}>{$_('common.cancel')}</button>
	</div>
</form>

<style>
	form { display: flex; flex-wrap: wrap; gap: 12px 24px; margin-top: 10px; padding: 14px; border: var(--w-bw) solid var(--w-line); border-radius: var(--radius-md); }
	form > .wide { display: grid; flex-basis: 100%; justify-items: start; }
	.wide input { width: min(100%, 420px); }
	form > .buttons { display: flex; flex-basis: 100%; gap: 6px; }
</style>
