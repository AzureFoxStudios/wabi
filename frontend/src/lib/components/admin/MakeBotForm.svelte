<script lang="ts">
	/**
	 * The + of the table for what is no AI: a bot with a name, a picture and its channels, or an address
	 * that posts in one channel. The password is typed once. What is shown only once, the key or the
	 * address, appears under the new row (AiSettings.svelte).
	 */
	import { onMount, untrack } from 'svelte';
	import { opensWhen } from '$lib/actions/opensWhen';
	import { _ } from '$lib/i18n';
	import { whyNot } from '$lib/aiConnections';
	import { freeNameLike, type Ai } from '$lib/aiList';
	import { notGiven, type BotRoomDeps } from '$lib/botRoomAccess';
	import { botRoomLabel, botRoomList, chooseAll, plannedChanges, type BotRoomChoices } from '$lib/botRoomList';
	import { holdsChat } from '$lib/channelTypes';
	import { listedMembers } from '$lib/guestMemberVisibility';
	import { closedRooms, closedToBots, makeAddress, makeBot, type ClosedRooms, type JustMade, type Place } from '$lib/ordinaryBots';
	import { uploadProfilePictureFile } from '$lib/profilePictureUpload';
	import { channels, serverMembers } from '$lib/socket';
	import BotRoomList from '../BotRoomList.svelte';
	import Select from '../ui/Select.svelte';
	import PickPicture from './PickPicture.svelte';

	let { kind, ais, deps, work, onmade, oncancel }: {
		kind: 'bot' | 'address';
		ais: Ai[];
		deps: BotRoomDeps;
		/** The server and account this form belongs to. */
		work: () => Place;
		onmade: (made: JustMade) => void;
		oncancel: () => void;
	} = $props();

	const uid = $props.id();
	let name = $state(untrack(() => freeNameLike(kind === 'bot' ? 'dice' : 'news', ais, listedMembers($serverMembers).map((member) => member.username))));
	let picture = $state.raw<File | null>(null), shown = $state('');
	/** The channels no new bot can work in. null: nobody can tell, and then the owner picks each one. */
	let closed = $state.raw<ClosedRooms | null | undefined>(undefined);
	/** null: every room. The owner's own choice once they touch the list. */
	let picked = $state.raw<BotRoomChoices | null>(null);
	let room = $state('');
	/** Spent on one step-up and never kept. */
	let password = $state('');
	let busy = $state(false), error = $state('');

	const every = $derived($channels.filter((room) => kind === 'bot' || holdsChat(room)));
	const offered = $derived(botRoomList(every.filter((room) => !closedToBots(room, $channels, closed, kind === 'address')), null));
	const leftOut = $derived(offered.length < botRoomList(every, null).length);
	const everyRoom = $derived(picked === null && Boolean(closed));
	const choices = $derived(picked ?? (closed ? chooseAll(offered, 'answer') : {}));
	const wanted = $derived(plannedChanges(offered, choices));
	const called = $derived(name.trim().replace(/^@/, ''));
	const ready = $derived(Boolean(password && called && closed !== undefined && (kind === 'bot' || room)));
	onMount(async () => { closed = await closedRooms(work(), deps); });

	$effect(() => {
		if (!picture) return;
		const url = URL.createObjectURL(picture);
		shown = url;
		return () => URL.revokeObjectURL(url);
	});

	async function create(event: SubmitEvent) {
		event.preventDefault();
		if (busy || !ready) return;
		const mine = work(), typed = { name: called, password }, everything = everyRoom;
		const text = { password: $_('pai.err_password'), signIn: $_('pai.err_signin'), setup: $_('member_ai.failed') };
		password = ''; error = ''; busy = true;
		try {
			// First: with a picture that cannot be used nothing is made yet.
			const sent = picture && await uploadProfilePictureFile(picture).catch((cause) => { throw new Error($_('bots.picture_refused', { values: { reason: whyNot(cause, $_('bot_rooms.r_network')) } })); });
			if (!mine.isCurrent()) return;
			if (kind === 'address') {
				const { id, address } = await makeAddress(mine, { ...typed, picture: sent, room }, deps, text);
				if (mine.isCurrent()) onmade({ id, address, missed: [], humanLeftOut: false });
			} else {
				const { id, key, pictureMissed, rooms } = await makeBot(mine, { ...typed, picture: sent, rooms: wanted }, deps, text);
				if (mine.isCurrent()) onmade({ id, key, pictureMissed, ...notGiven(rooms, everything) });
			}
		} catch (cause) {
			if (mine.isCurrent()) error = whyNot(cause, $_('member_ai.unsure'));
		} finally { busy = false; }
	}
</script>

<form onsubmit={create} aria-label={$_(kind === 'bot' ? 'bots.make' : 'bots.address')} aria-busy={busy}>
	<p>{$_(kind === 'bot' ? 'bots.make_hint' : 'bots.address_hint')}</p>
	<PickPicture {shown} name={called} disabled={busy} onpick={(file) => (picture = file)} />
	<label class="field"><span>{$_('ai_list.name')}</span><input class="w-field" bind:value={name} maxlength="32" autocomplete="off" autocapitalize="none" spellcheck="false" disabled={busy} /></label>
	{#if kind === 'bot'}
		{#if closed === null}<p role="status">{$_('bots.rooms_unread')}</p>{/if}
		<details use:opensWhen={closed === null}>
			<summary>{closed === undefined ? $_('bot_rooms.loading') : everyRoom ? $_('bots.all_rooms', { values: { count: offered.length } }) : $_('ai_list.some_rooms', { values: { count: wanted.length, all: offered.length } })} <span>{$_('ai_list.change')}</span></summary>
			<BotRoomList rooms={offered} {choices} onchoose={(next) => (picked = next)} label={$_('ai_list.rooms')} isNew disabled={busy || closed === undefined} />
		</details>
	{:else}
		<div class="field"><span id="{uid}-room">{$_('bots.one_channel')}</span>
			<Select ariaLabel={$_('bots.one_channel')} placeholder={$_('bots.pick_channel')} options={offered.map((entry) => ({ value: entry.id, label: botRoomLabel(entry, offered, (key) => $_(key)) }))} bind:value={room} disabled={busy || closed === undefined} />
		</div>
	{/if}
	{#if leftOut}<p>{$_('bots.not_listed')}</p>{/if}
	<label class="field"><span>{$_('pai.password')}</span><input class="w-field" type="password" bind:value={password} autocomplete="current-password" disabled={busy} /></label>
	{#if error}<p class="problem" role="alert">{error}</p>{/if}
	<div class="ends">
		<button type="submit" class="w-btn w-btn--primary" disabled={busy || !ready}>{$_(busy ? 'bots.making' : kind === 'bot' ? 'bots.make_it' : 'bots.make_address')}</button>
		<button type="button" class="w-btn w-btn--quiet" disabled={busy} onclick={oncancel}>{$_('common.cancel')}</button>
	</div>
</form>

<style>
	form { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; padding: 18px 20px 20px; border-radius: var(--radius-md); background: var(--w-lift); }
	p { margin: 0; color: var(--w-mute); font: var(--w-t-small); overflow-wrap: anywhere; text-wrap: pretty; }
	.field { display: grid; gap: 6px; justify-items: start; max-width: 22rem; font: var(--w-t-label); }
	.field input { width: 100%; }
	.ends { display: flex; flex-wrap: wrap; gap: 8px; }
	summary { width: fit-content; padding: 4px 0; font: var(--w-t-label); cursor: pointer; }
	summary span { color: var(--w-accent); font-weight: 400; text-decoration: underline; }
	summary:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
	details[open] > summary { margin-bottom: 10px; }
	.problem { color: var(--w-danger); }
	@media (max-width: 640px) {
		form { padding: 14px 12px 16px; }
		.ends > button { min-height: 44px; }
		.ends > button:first-child { flex: 1; }
		summary { padding: 12px 0; }
	}
</style>
