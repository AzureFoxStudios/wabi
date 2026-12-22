<script lang="ts">
	/**
	 * Admin › Channels: the server owner picks a bot and ticks the rooms it may use.
	 * What to send, in which order, and what really got saved is decided in botRoomAccess.ts;
	 * this file only shows it. Other admins see a sentence and no controls.
	 */
	import { onDestroy, onMount, tick, untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import { requestStepupToken } from '$lib/api/stepup';
	import { botsMadeHere, requestedBotRooms } from '$lib/botRoomsNavigation';
	import { authSessionGeneration, getAuthToken, onAuthSessionCleared } from '$lib/authSession';
	import {
		botAccounts, botRoomGroups, botRoomLabel, botRoomList, chooseRoom, loadBotRooms, plannedChanges, saveBotRooms,
		type BotRoom, type BotRoomAccess, type BotRoomChoices, type BotRoomDeps, type BotRoomFailure, type BotRoomReason, type NotSentReason
	} from '$lib/botRoomAccess';
	import { confirmAction } from '$lib/confirm';
	import { activeServerUrl, getServerUrl } from '$lib/serverUrl';
	import { channels, currentUser, serverMembers, users } from '$lib/socket';

	const SEARCH_FROM = 9;
	const uid = $props.id();

	let open = $state(false);
	let botId = $state<number | null>(null);
	/** What the server says is saved; null while that is not known, and then no ticks are shown. */
	let access = $state.raw<BotRoomAccess | null>(null);
	let choices = $state.raw<BotRoomChoices>({});
	let search = $state('');
	/** The owner's password, spent on one step-up when saving and never kept. */
	let password = $state('');
	let loading = $state(false);
	let saving = $state(false);
	let loadProblem = $state<BotRoomReason | 'unread' | null>(null);
	let sendProblem = $state<NotSentReason | null>(null);
	let failed = $state.raw<(BotRoomFailure & { name: string })[]>([]);
	let saved = $state(false);
	let epoch = 0;

	let panel = $state<HTMLDetailsElement | null>(null);
	let picker = $state<HTMLSelectElement | null>(null);
	let passwordField = $state<HTMLInputElement | null>(null);
	let outcome = $state<HTMLElement | null>(null);

	const isOwner = $derived($currentUser?.highestRole === 'owner');
	/** Changes only when the server, the account or its ownership does, not with every profile update. */
	const realm = $derived(JSON.stringify([$activeServerUrl, $currentUser?.dbUserId ?? null, isOwner]));
	const bots = $derived(botAccounts([$serverMembers, $users], $botsMadeHere.filter((made) => made.server === $activeServerUrl).map((made) => made.bot)));
	const botName = $derived(bots.find((bot) => bot.id === botId)?.name ?? '');
	const rooms = $derived(access ? botRoomList($channels, access) : []);
	const groups = $derived(botRoomGroups(rooms, search));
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

	function clear() {
		epoch++;
		access = null; choices = {}; search = ''; password = '';
		loading = false; saving = false; saved = false;
		loadProblem = null; sendProblem = null; failed = [];
	}
	function retire() { clear(); botId = null; }

	$effect(() => { realm; untrack(retire); });
	onMount(() => onAuthSessionCleared(retire));
	onDestroy(retire);
	// The password field is only there while a room is being added; so is what was typed in it.
	$effect(() => { if (!planned.add.length) password = ''; });
	$effect(() => {
		const wanted = $requestedBotRooms;
		if (!wanted || !isOwner) return;
		untrack(() => {
			requestedBotRooms.set(null);
			if (wanted.server !== getServerUrl()) return;
			open = true;
			show(wanted.botUserId);
			// After Admin has put the focus on its own Back button.
			void tick().then(() => requestAnimationFrame(() => { panel?.scrollIntoView({ block: 'start' }); picker?.focus({ preventScroll: true }); }));
		});
	});

	function show(id: number | null) {
		clear();
		botId = id;
		void load();
	}

	async function pick(select: HTMLSelectElement) {
		const id = Number(select.value) || null;
		if (dirty) {
			const ticket = epoch;
			const leave = await confirmAction({ title: $_('bot_rooms.discard_title', { values: { name: botName } }), body: $_('bot_rooms.discard_body'), confirm: $_('bot_rooms.discard'), cancel: $_('common.cancel') });
			if (ticket !== epoch) return;
			if (!leave) { select.value = String(botId ?? ''); return; }
		}
		show(id);
	}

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

	function tickRoom(room: BotRoom, allow: boolean) {
		choices = chooseRoom(choices, room, allow);
		saved = false; sendProblem = null; failed = [];
	}

	async function save(event: SubmitEvent) {
		event.preventDefault();
		if (saving || botId === null || !access || !dirty || (planned.add.length && !password)) return;
		const { add, remove } = planned, spent = password, work = scope(botId);
		const nameOf = new Map([...add, ...remove].map((room) => [room.id, label(room)]));
		password = '';
		saving = true; saved = false; sendProblem = null; failed = [];
		const result = await saveBotRooms({ ...work, add: add.map((room) => room.id), remove: remove.map((room) => room.id), password: spent }, deps);
		if (result.kind === 'stopped' || !work.isCurrent()) return;
		saving = false;
		if (result.kind === 'notSent') {
			sendProblem = result.reason;
		} else {
			choices = {};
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

<details class="bot-rooms" bind:this={panel} bind:open>
	<summary>
		<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
		<span><strong>{$_('bot_rooms.title')}</strong><small>{$_('bot_rooms.hint')}</small></span>
	</summary>

	{#if open}
		<div class="br-body">
			{#if !isOwner}
				<p>{$_('bot_rooms.owner_only')}</p>
			{:else if $serverMembers.length === 0 && bots.length === 0}
				<p role="status">{$_('bot_rooms.bots_loading')}</p>
			{:else if bots.length === 0}
				<div class="br-empty"><strong>{$_('bot_rooms.no_bots_title')}</strong><p>{$_('bot_rooms.no_bots')}</p></div>
			{:else}
				<div class="br-pick">
					<label for="{uid}-bot">{$_('bot_rooms.bot_label')}</label>
					<select id="{uid}-bot" class="w-field" bind:this={picker} value={botId ?? ''} disabled={saving} aria-describedby="{uid}-made" onchange={(event) => void pick(event.currentTarget)}>
						<option value="">{$_('bot_rooms.choose_bot')}</option>
						{#each bots as bot (bot.id)}<option value={bot.id}>{bot.name}</option>{/each}
					</select>
					<small id="{uid}-made">{$_('bot_rooms.where_made')}</small>
				</div>

				<div class="br-means" id="{uid}-means">
					<strong>{$_('bot_rooms.means_title')}</strong>
					<ul>
						<li>{$_('bot_rooms.means_read')}</li>
						<li>{$_('bot_rooms.means_write')}</li>
						<li>{$_('bot_rooms.means_chat')}</li>
						<li>{$_('bot_rooms.means_role')}</li>
					</ul>
				</div>

				{#if botId !== null}
					<div class="br-outcome" tabindex="-1" bind:this={outcome}>
						{#if loadProblem}
							<div class="br-note br-error" role="alert">
								<p>{loadProblem === 'unread' ? $_('bot_rooms.unread') : `${$_('bot_rooms.load_failed', { values: { name: botName } })} ${$_(`bot_rooms.r_${loadProblem}`)}`}</p>
								<button type="button" class="w-btn" onclick={() => void load()}>{$_('bot_rooms.load_again')}</button>
							</div>
						{:else if failed.length}
							<div class="br-note br-error" role="alert">
								<p>{$_('bot_rooms.not_changed')}</p>
								<ul>{#each failed as room (room.id)}<li>{$_(room.wanted ? 'bot_rooms.not_added' : 'bot_rooms.not_removed', { values: { room: room.name } })} {$_(`bot_rooms.r_${room.reason}`)}</li>{/each}</ul>
								<p>{$_('bot_rooms.ticks_true')}</p>
							</div>
						{:else if saved && access}
							<p class="br-note" role="status">{$_('bot_rooms.saved', { values: { name: botName, count: rooms.filter((room) => room.granted).length } })}</p>
						{/if}
					</div>

					{#if loading}
						<p role="status">{$_('bot_rooms.loading', { values: { name: botName } })}</p>
					{:else if access}
						<form onsubmit={save} aria-busy={saving}>
							{#if rooms.length === 0}
								<p>{$_('bot_rooms.no_rooms')}</p>
							{:else}
								{#if rooms.length >= SEARCH_FROM}
									<input class="w-field br-search" type="search" bind:value={search} placeholder={$_('bot_rooms.search')} aria-label={$_('bot_rooms.search')} onkeydown={(event) => { if (event.key === 'Enter') event.preventDefault(); }} />
								{/if}
								<div role="group" aria-label={$_('bot_rooms.rooms_label', { values: { name: botName } })} aria-describedby="{uid}-means">
									{#each groups as group (group.labelKey)}
										<div class="br-group" role="group" aria-labelledby="{uid}-g-{group.labelKey}">
											<h4 id="{uid}-g-{group.labelKey}">{$_(group.labelKey)}</h4>
											<div class="br-rooms">
												{#each group.rooms as room (room.id)}
													{@const ticked = choices[room.id] ?? room.granted}
													<label class="br-room" class:br-room--changed={ticked !== room.granted}>
														<input type="checkbox" class="w-check" checked={ticked} disabled={saving} aria-labelledby="{uid}-n-{room.id}" aria-describedby="{uid}-d-{room.id}" onchange={(event) => tickRoom(room, event.currentTarget.checked)} />
														<span class="br-room__text">
															<b id="{uid}-n-{room.id}">#{room.name}</b>
															<span id="{uid}-d-{room.id}">
																{#if ticked !== room.granted}<small class="br-pending">{$_(ticked ? 'bot_rooms.will_add' : 'bot_rooms.will_remove')}</small>{/if}
																{#if room.unprompted}<small>{$_('bot_rooms.unprompted')}</small>{/if}
															</span>
														</span>
													</label>
												{/each}
											</div>
										</div>
									{:else}
										<p role="status">{$_('bot_rooms.no_match')}</p>
									{/each}
								</div>
							{/if}

							<p class="br-private">{access.privateChatCount ? $_('bot_rooms.private_some', { values: { count: access.privateChatCount } }) : $_('bot_rooms.private_none')}</p>

							<div class="br-save">
								<div class="br-plan" aria-live="polite">
									{#if planned.add.length}<p>{$_('bot_rooms.to_add', { values: { rooms: names(planned.add) } })}</p>{/if}
									{#if planned.remove.length}<p>{$_('bot_rooms.to_remove', { values: { rooms: names(planned.remove) } })}</p>{/if}
									{#if !dirty}<p>{$_('bot_rooms.no_changes')}</p>{/if}
								</div>
								{#if sendProblem}<p class="br-note br-error" role="alert" id="{uid}-problem">{$_(`bot_rooms.ns_${sendProblem}`)}</p>{/if}
								{#if planned.add.length}
									<label class="br-password">
										<span>{$_('bot_rooms.password')}</span>
										<input class="w-field" type="password" autocomplete="current-password" bind:this={passwordField} bind:value={password} disabled={saving} aria-invalid={sendProblem === 'password'} aria-describedby={sendProblem ? `${uid}-problem` : undefined} />
									</label>
								{/if}
								<div class="br-actions">
									<button type="submit" class="w-btn w-btn--primary" disabled={saving || !dirty || (planned.add.length > 0 && !password)}>{saving ? $_('bot_rooms.saving') : $_('bot_rooms.save')}</button>
									{#if dirty}<button type="button" class="w-btn" disabled={saving} onclick={() => { choices = {}; sendProblem = null; }}>{$_('bot_rooms.undo')}</button>{/if}
								</div>
							</div>
						</form>
					{/if}
				{/if}
			{/if}
		</div>
	{/if}
</details>

<style>
	.bot-rooms { margin-bottom: 18px; border: var(--w-bw, 1px) solid var(--w-line); border-radius: calc(14px * var(--w-rs, 1)); background: var(--w-bg2); font: 400 calc(13.5px * var(--w-fs, 1))/1.5 var(--w-sans); color: var(--w-text); }
	summary { display: flex; align-items: flex-start; gap: 10px; padding: 16px 20px; border-radius: inherit; cursor: pointer; list-style: none; }
	summary::-webkit-details-marker { display: none; }
	summary:focus-visible { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	summary svg { flex: none; margin-top: 3px; color: var(--w-mute); }
	details[open] > summary svg { transform: rotate(90deg); }
	summary span { display: grid; gap: 2px; min-width: 0; }
	summary strong { font: 600 calc(16px * var(--w-fs, 1))/1.4 var(--w-sans); }
	small { font: 400 calc(12.5px * var(--w-fs, 1))/1.5 var(--w-sans); color: var(--w-mute); }
	p { margin: 0; color: var(--w-mute); overflow-wrap: anywhere; }
	ul { margin: 4px 0 0; padding-inline-start: 18px; }
	.br-body { display: grid; gap: 16px; padding: 0 20px 20px; }
	.br-body > *, form > * { min-width: 0; }
	.br-empty { padding: 14px; border: var(--w-bw, 1px) dashed var(--w-line-strong); border-radius: calc(12px * var(--w-rs, 1)); }
	.br-pick { display: grid; gap: 6px; max-width: 30rem; }
	.br-pick label, .br-password span { font-weight: 600; }
	.br-means { padding: 12px 14px; border: var(--w-bw, 1px) solid var(--w-line); border-radius: calc(12px * var(--w-rs, 1)); background: var(--w-bg); }
	.br-means li { color: var(--w-mute); }
	.br-outcome { outline: none; }
	.br-outcome:empty { display: none; }
	.br-note { display: grid; gap: 8px; justify-items: start; padding: 10px 12px; border: var(--w-bw, 1px) solid var(--w-line-strong); border-radius: calc(10px * var(--w-rs, 1)); background: var(--w-bg); color: var(--w-text); }
	.br-note p, .br-note li { color: inherit; overflow-wrap: anywhere; }
	.br-error { border-color: color-mix(in srgb, var(--w-danger) 60%, transparent); color: var(--w-danger); }
	form { display: grid; gap: 16px; }
	.br-search { max-width: 30rem; }
	.br-group { margin-bottom: 12px; }
	h4 { margin: 0 0 2px; font: 600 calc(12px * var(--w-fs, 1)) var(--w-mono); letter-spacing: 0.08em; text-transform: uppercase; color: var(--w-mute); }
	.br-rooms { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 240px), 1fr)); gap: 0 14px; }
	.br-room { display: flex; align-items: flex-start; gap: 10px; min-width: 0; padding: 9px 8px; border-radius: calc(8px * var(--w-rs, 1)); cursor: pointer; }
	.br-room:hover { background: var(--w-raise); }
	.br-room:has(:focus-visible) { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	.br-room--changed { background: var(--w-raise); }
	.br-room .w-check { margin-top: 2px; }
	.br-room__text, .br-room__text > span { display: grid; min-width: 0; overflow-wrap: anywhere; }
	.br-room b { font-weight: 600; }
	.br-pending { color: var(--w-text); font-weight: 600; }
	.br-save { display: grid; gap: 12px; padding-top: 14px; border-top: var(--w-bw, 1px) solid var(--w-line); }
	.br-password { display: grid; gap: 6px; max-width: 30rem; }
	.br-actions { display: flex; flex-wrap: wrap; gap: 10px; }
	@media (max-width: 640px) {
		summary { padding: 14px; }
		.br-body { padding: 0 14px 16px; }
		.br-room { min-height: 44px; box-sizing: border-box; }
		.br-actions button { flex: 1 1 8rem; }
	}
</style>
