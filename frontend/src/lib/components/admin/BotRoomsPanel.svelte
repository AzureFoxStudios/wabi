<script lang="ts">
	/**
	 * Server Center › AI: the server owner picks a bot, ticks the rooms it may use and saves.
	 * What to send, in which order, and what really got saved is decided in botRoomAccess.ts; the
	 * list with its ticks is BotRoomList.svelte. Other admins see a sentence and no controls.
	 */
	import { onDestroy, onMount, tick, untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import { requestStepupToken } from '$lib/api/stepup';
	import { authSessionGeneration, getAuthToken, onAuthSessionCleared } from '$lib/authSession';
	import { botAccounts, loadBotRooms, saveBotRooms, saveUnprompted, type BotAccount, type BotRoomAccess, type BotRoomDeps, type BotRoomFailure, type BotRoomReason, type NotSentReason } from '$lib/botRoomAccess';
	import { loadBots } from '$lib/botLog';
	import { botRoomLabel, botRoomList, plannedChanges, type BotRoom, type BotRoomChoices } from '$lib/botRoomList';
	import { botRoomsRequest, botRoomsSaves } from '$lib/botRoomsLink';
	import { confirmAction } from '$lib/confirm';
	import { activeServerUrl, getServerUrl } from '$lib/serverUrl';
	import { channels, currentUser, serverMembers, users } from '$lib/socket';
	import BotRoomList from '../BotRoomList.svelte';

	const uid = $props.id();

	let open = $state(false);
	let botId = $state<number | null>(null);
	/** What the server says is saved; null while that is not known, and then no ticks are shown. */
	let access = $state.raw<BotRoomAccess | null>(null);
	let choices = $state.raw<BotRoomChoices>({});
	/** The owner's password, spent on one step-up when saving and never kept. */
	let password = $state('');
	let loading = $state(false);
	let saving = $state(false);
	let loadProblem = $state<BotRoomReason | 'unread' | null>(null);
	let sendProblem = $state<NotSentReason | null>(null);
	let sendWait = $state('');
	let failed = $state.raw<(BotRoomFailure & { name: string })[]>([]);
	/** The room whose switch "without being called" is not as asked. */
	let notSwitched = $state.raw<(BotRoomFailure & { name: string }) | null>(null);
	let saved = $state(false);
	let epoch = 0;

	let panel = $state<HTMLDetailsElement | null>(null);
	let passwordField = $state<HTMLInputElement | null>(null);
	let outcome = $state<HTMLElement | null>(null);

	const isOwner = $derived($currentUser?.highestRole === 'owner');
	/** Changes only when the server, the account or its ownership does, not with every profile update. */
	const realm = $derived(JSON.stringify([$activeServerUrl, $currentUser?.dbUserId ?? null, isOwner]));
	/** A bot this panel was sent, which the member lists may not have yet. */
	let sent = $state.raw<BotAccount | null>(null);
	const listed = $derived(botAccounts([$serverMembers, $users]));
	const bots = $derived(sent && !listed.some((bot) => bot.id === sent?.id) ? [...listed, sent] : listed);
	/** Bots whose key is switched off, as the server says; none are marked while that is not known. */
	let off = $state.raw(new Set<number>());
	async function loadOff() {
		const server = getServerUrl(), before = realm;
		await ensureFreshAccessToken(server).catch(() => undefined);
		const answer = await loadBots({ server, token: getAuthToken(server) ?? '' });
		if (before === realm && answer.view === 'ready') off = new Set(answer.data.filter((bot) => bot.off).map((bot) => bot.id));
	}
	$effect(() => { realm; const wanted = open && isOwner; untrack(() => { off = new Set(); if (wanted) void loadOff(); }); });
	const botName = $derived(bots.find((bot) => bot.id === botId)?.name ?? '');
	const rooms = $derived(access ? botRoomList($channels, access) : []);
	const planned = $derived(plannedChanges(rooms, choices));
	const dirty = $derived(planned.add.length + planned.remove.length > 0);
	const label = (room: BotRoom) => botRoomLabel(room, rooms, (key) => $_(key));
	const names = (list: BotRoom[]) => list.map(label).join(', ');

	const deps: BotRoomDeps = {
		refresh: (server) => ensureFreshAccessToken(server),
		token: (server) => getAuthToken(server),
		stepup: requestStepupToken,
		fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(30_000) }),
		wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		now: () => Date.now()
	};

	/** The server, account and visit this work belongs to, taken before anything is awaited. */
	function scope(botUserId: number) {
		const ticket = ++epoch, origin = getServerUrl(), actor = $currentUser?.dbUserId, generation = authSessionGeneration(origin);
		return {
			origin, botUserId,
			isCurrent: () => ticket === epoch && isOwner && origin === getServerUrl() && actor === $currentUser?.dbUserId && generation === authSessionGeneration(origin)
		};
	}

	function forget() { saved = false; sendProblem = null; failed = []; notSwitched = null; }
	function clear() {
		epoch++;
		access = null; choices = {}; password = '';
		loading = false; saving = false; loadProblem = null;
		forget();
	}
	function retire() { clear(); botId = null; sent = null; }

	$effect(() => { realm; untrack(retire); });
	onMount(() => onAuthSessionCleared(retire));
	onDestroy(retire);
	// The password field is only there while a room is being added; so is what was typed in it.
	$effect(() => { if (!open || !planned.add.length) password = ''; });

	/** False when the owner stays with the changes that are not saved yet. */
	async function choose(id: number | null): Promise<boolean> {
		if (dirty) {
			const ticket = epoch;
			const leave = await confirmAction({ title: $_('bot_rooms.discard_title', { values: { name: botName } }), body: $_('bot_rooms.discard_body'), confirm: $_('bot_rooms.discard'), cancel: $_('common.cancel') });
			if (ticket !== epoch || !leave) return false;
		}
		clear();
		botId = id;
		void load();
		return true;
	}

	async function pick(select: HTMLSelectElement) {
		if (!(await choose(Number(select.value) || null))) select.value = String(botId ?? '');
	}

	async function show(bot: BotAccount) {
		botRoomsRequest.set(null);
		if (!isOwner || saving) return;
		sent = bot;
		open = true;
		if (botId !== bot.id && !(await choose(bot.id))) return;
		await tick();
		panel?.scrollIntoView({ block: 'start' });
		panel?.querySelector('summary')?.focus({ preventScroll: true });
	}
	$effect(() => { const bot = $botRoomsRequest; if (bot) untrack(() => void show(bot)); });

	async function load() {
		if (botId === null || !isOwner) return;
		const work = scope(botId);
		access = null; loadProblem = null; loading = true;
		const result = await loadBotRooms(work, deps);
		if (result.kind === 'stopped' || !work.isCurrent()) return;
		loading = false;
		if (result.kind === 'loaded') access = result.access;
		else loadProblem = result.reason;
	}

	/** Sent at once, and apart from the ticks that wait to be saved. The switch moves when the server lists it so. */
	async function allowUnprompted(room: BotRoom, allow: boolean) {
		if (saving || botId === null) return;
		const work = scope(botId), name = label(room);
		saving = true;
		forget();
		const result = await saveUnprompted({ ...work, channelId: room.id, allow }, deps);
		if (result.kind === 'stopped' || !work.isCurrent()) return;
		saving = false;
		if (result.kind === 'done') {
			access = result.access;
			notSwitched = result.failed.length ? { ...result.failed[0], name } : null;
		} else {
			access = null;
			loadProblem = 'unread';
			await tick();
			outcome?.focus();
		}
	}

	async function save(event: SubmitEvent) {
		event.preventDefault();
		if (saving || botId === null || !access || !dirty || (planned.add.length && !password)) return;
		const { add, remove } = planned, spent = password, work = scope(botId);
		const nameOf = new Map([...add, ...remove].map((room) => [room.id, label(room)]));
		password = '';
		saving = true;
		forget();
		const result = await saveBotRooms({ ...work, add: add.map((room) => room.id), remove: remove.map((room) => room.id), password: spent }, deps);
		if (result.kind === 'stopped' || !work.isCurrent()) return;
		saving = false;
		if (result.kind === 'notSent') {
			sendProblem = result.reason;
			sendWait = result.wait ?? '';
		} else {
			choices = {};
			botRoomsSaves.update((count) => count + 1);
			access = result.kind === 'done' ? result.access : null;
			if (result.kind === 'unread') loadProblem = 'unread';
			else if (result.failed.length) failed = result.failed.map((room) => ({ ...room, name: nameOf.get(room.id) ?? room.id }));
			else saved = true;
		}
		await tick();
		// The Save button and the password field may be gone now: keep the focus where the news is.
		if (sendProblem === 'password') passwordField?.focus();
		else outcome?.focus();
	}
</script>

<details class="bot-rooms" bind:open bind:this={panel}>
	<summary>
		<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
		<strong>{$_('bot_rooms.title')}</strong>
	</summary>

	{#if open}
		<div class="body">
			{#if !isOwner}
				<p>{$_('bot_rooms.owner_only')}</p>
			{:else if $serverMembers.length === 0 && bots.length === 0}
				<p role="status">{$_('bot_rooms.bots_loading')}</p>
			{:else if bots.length === 0}
				<p><strong>{$_('bot_rooms.no_bots')}</strong> {$_('bot_rooms.new_bot')}</p>
			{:else}
				<div class="field">
					<label for="{uid}-bot">{$_('bot_rooms.bot_label')}</label>
					<select id="{uid}-bot" class="w-field" value={botId ?? ''} disabled={saving} onchange={(event) => void pick(event.currentTarget)}>
						<option value="">{$_('bot_rooms.choose_bot')}</option>
						{#each bots as bot (bot.id)}<option value={bot.id}>{off.has(bot.id) ? $_('bot_rooms.switched_off', { values: { name: bot.name } }) : bot.name}</option>{/each}
					</select>
				</div>
				<p id="{uid}-means">{$_(botId === null ? 'bot_rooms.new_bot' : 'bot_rooms.means')}</p>

				{#if botId !== null}
					<div class="outcome" tabindex="-1" bind:this={outcome}>
						{#if loadProblem}
							<div class="note problem" role="alert">
								<p>{loadProblem === 'unread' ? $_('bot_rooms.unread') : `${$_('bot_rooms.load_failed')} ${$_(`bot_rooms.r_${loadProblem}`)}`}</p>
								<button type="button" class="w-btn" onclick={() => void load()}>{$_('bot_rooms.load_again')}</button>
							</div>
						{:else if failed.length}
							<div class="note problem" role="alert">
								<p>{$_('bot_rooms.not_changed')}</p>
								<ul>{#each failed as room (room.id)}<li>{$_(room.wanted ? 'bot_rooms.not_added' : 'bot_rooms.not_removed', { values: { room: room.name } })} {$_(`bot_rooms.r_${room.reason}`)}</li>{/each}</ul>
							</div>
						{:else if notSwitched}
							<p class="note problem" role="alert">{$_('bot_rooms.unprompted_failed', { values: { room: notSwitched.name } })} {$_(`bot_rooms.r_${notSwitched.reason}`)}</p>
						{:else if saved}
							<p class="note" role="status">{$_('bot_rooms.saved')}</p>
						{/if}
					</div>

					{#if loading}
						<p role="status">{$_('bot_rooms.loading')}</p>
					{:else if access}
						<form onsubmit={save} aria-busy={saving}>
							{#key botId}
								<BotRoomList {rooms} {choices} onchoose={(next) => { choices = next; forget(); }} label={$_('bot_rooms.rooms_label', { values: { name: botName } })} describedby="{uid}-means" disabled={saving} changedNote={$_('bot_rooms.not_saved')} onunprompted={(room, allow) => void allowUnprompted(room, allow)} />
							{/key}
							<p>{$_('bot_rooms.private_chats', { values: { count: access.privateChatCount } })}</p>
							<div class="plan" aria-live="polite">
								{#if planned.add.length}<p>{$_('bot_rooms.to_add', { values: { rooms: names(planned.add) } })}</p>{/if}
								{#if planned.remove.length}<p>{$_('bot_rooms.to_remove', { values: { rooms: names(planned.remove) } })}</p>{/if}
							</div>
							{#if sendProblem}<p class="note problem" role="alert" id="{uid}-problem">{sendWait || $_(`bot_rooms.ns_${sendProblem}`)}</p>{/if}
							{#if planned.add.length}
								<label class="field">
									<span>{$_('bot_rooms.password')}</span>
									<input class="w-field" type="password" autocomplete="current-password" bind:this={passwordField} bind:value={password} disabled={saving} aria-invalid={sendProblem === 'password'} aria-describedby={sendProblem ? `${uid}-problem` : undefined} />
								</label>
							{/if}
							<button type="submit" class="w-btn w-btn--primary" disabled={saving || !dirty || (planned.add.length > 0 && !password)}>{saving ? $_('bot_rooms.saving') : $_('bot_rooms.save')}</button>
						</form>
					{/if}
				{/if}
			{/if}
		</div>
	{/if}
</details>

<style>
	.bot-rooms { border-top: var(--w-bw) solid var(--w-line); font: 400 calc(13.5px * var(--w-fs, 1))/1.5 var(--w-sans); color: var(--w-text); }
	summary { display: flex; align-items: center; gap: 10px; padding: 20px 0; cursor: pointer; list-style: none; }
	summary strong { font: 600 calc(16px * var(--w-fs, 1))/1.4 var(--w-sans); }
	summary::-webkit-details-marker { display: none; }
	summary:focus-visible { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	summary svg { flex: none; color: var(--w-mute); }
	details[open] > summary svg { transform: rotate(90deg); }
	.body, form { display: grid; gap: 14px; min-width: 0; }
	.body { padding: 0 0 24px; }
	p { margin: 0; color: var(--w-mute); overflow-wrap: anywhere; }
	strong { color: var(--w-text); }
	.field { display: grid; gap: 6px; max-width: 30rem; font-weight: 600; }
	.outcome { outline: none; }
	.outcome:empty { display: none; }
	/* Kept in the page while empty, so that a screen reader hears the first change too. */
	.plan:empty { margin-top: -14px; }
	.note { padding: 10px 12px; border: var(--w-bw, 1px) solid var(--w-line-strong); border-radius: calc(10px * var(--w-rs, 1)); background: var(--w-bg); color: var(--w-text); }
	.problem { display: grid; gap: 8px; justify-items: start; border-color: color-mix(in srgb, var(--w-danger) 60%, transparent); color: var(--w-danger); }
	.note p, .note li { color: inherit; overflow-wrap: anywhere; }
	ul { margin: 0; padding-inline-start: 18px; }
	form > button { justify-self: start; }
	@media (max-width: 640px) {
		summary { padding: 16px 0; }
		.body { padding: 0 0 20px; }
		form > button { justify-self: stretch; min-height: 44px; }
	}
</style>
