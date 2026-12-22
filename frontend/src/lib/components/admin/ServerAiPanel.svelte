<script lang="ts">
	/**
	 * Server Center › Channels: the server owner connects an AI app to the whole server. They pick
	 * the app, tick its rooms and type their password once; what comes back is an invite to send.
	 * Its rooms are changed afterwards in "Rooms a bot may use", like those of any bot.
	 */
	import { onDestroy, onMount, untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import { AI_APPS, aiAppName, createServerAiConnection, reachableFromTheWeb, serverSetupLine, type AiApp, type AiConnection } from '$lib/aiConnections';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import { requestStepupToken } from '$lib/api/stepup';
	import { authSessionGeneration, getAuthToken, onAuthSessionCleared } from '$lib/authSession';
	import { loadBotRooms, type BotRoomAccess, type BotRoomDeps, type BotRoomFailure } from '$lib/botRoomAccess';
	import { botRoomLabel, botRoomList, plannedChanges, type BotRoomChoices } from '$lib/botRoomList';
	import { botRoomsRequest, botRoomsSaves } from '$lib/botRoomsLink';
	import { activeServerUrl, getServerUrl } from '$lib/serverUrl';
	import { channels, currentUser } from '$lib/socket';
	import { isCurrentTailcatProxy } from '$lib/tailcatConnection';
	import BotRoomList from '../BotRoomList.svelte';

	const uid = $props.id();
	const APPS: AiApp[] = [...AI_APPS.map((entry) => entry.id), 'other'];

	let open = $state(false);
	let app = $state<AiApp>('codex');
	/** null while not known. */
	let connections = $state.raw<AiConnection[] | null>(null);
	/** What the server says the chosen app's bot may use; null while not known. */
	let access = $state.raw<BotRoomAccess | null>(null);
	let choices = $state.raw<BotRoomChoices>({});
	/** The owner's password, spent on one step-up and never kept. */
	let password = $state('');
	let busy = $state(false), copied = $state(false), confirming = $state(false);
	let error = $state(''), loadFailed = $state(false), roomsFailed = $state(false);
	/** Rooms that were ticked for a new invite and not saved; null when all were. */
	let missed = $state.raw<BotRoomFailure[] | null>(null);
	let epoch = 0;

	const isOwner = $derived($currentUser?.highestRole === 'owner');
	const realm = $derived(JSON.stringify([$activeServerUrl, $currentUser?.dbUserId ?? null, isOwner]));
	const connection = $derived(connections?.find((entry) => entry.app === app) ?? null);
	const name = $derived(aiAppName(app));
	const invite = $derived(connection ? `${$_(`server_ai.invite_${app}`)}\n\n${serverSetupLine(app, connection.url)}\n\n${$_('pai.invite_allow')}` : '');
	const offered = $derived(botRoomList($channels, null));
	const ticked = $derived(plannedChanges(offered, choices).add);
	const rooms = $derived(access ? botRoomList($channels, access).filter((room) => room.granted) : []);
	const people = $derived([...new Set(connection?.people?.map((person) => person.name) ?? [])].join(', '));

	const deps: BotRoomDeps = {
		refresh: (server) => ensureFreshAccessToken(server),
		token: (server) => getAuthToken(server),
		stepup: requestStepupToken,
		fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(30_000) }),
		wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		now: () => Date.now()
	};

	/** The server, account and visit this work belongs to, taken before anything is awaited. */
	function scope() {
		const ticket = ++epoch, origin = getServerUrl(), actor = $currentUser?.dbUserId, generation = authSessionGeneration(origin);
		return { origin, isCurrent: () => ticket === epoch && isOwner && origin === getServerUrl() && actor === $currentUser?.dbUserId && generation === authSessionGeneration(origin) };
	}
	function forget() { password = ''; error = ''; copied = false; confirming = false; missed = null; roomsFailed = false; access = null; }
	function retire() { epoch++; forget(); connections = null; choices = {}; busy = false; loadFailed = false; }

	async function request(origin: string, path: string, method = 'GET'): Promise<unknown> {
		await deps.refresh(origin).catch(() => false);
		const response = await deps.fetch(`${origin}/api/ai-connections${path}`, { method, headers: { Authorization: `Bearer ${deps.token(origin)}` } });
		if (!response.ok) throw new Error(String(response.status));
		return response.json();
	}

	async function load() {
		if (!isOwner) return;
		const work = scope();
		loadFailed = false;
		const answer = (await request(work.origin, '/server').catch(() => null)) as { connections?: AiConnection[] } | null;
		if (!work.isCurrent()) return;
		if (!Array.isArray(answer?.connections)) { loadFailed = true; return; }
		connections = answer.connections;
		await loadRooms(work);
	}
	async function loadRooms(work = scope()) {
		const bot = connection?.botUserId;
		access = null; roomsFailed = false;
		if (!bot) return;
		const result = await loadBotRooms({ ...work, botUserId: bot }, deps);
		if (result.kind === 'stopped' || !work.isCurrent()) return;
		if (result.kind === 'loaded') access = result.access;
		else roomsFailed = true;
	}

	$effect(() => { realm; const shown = open; untrack(() => { retire(); if (shown) void load(); }); });
	$effect(() => { if ($botRoomsSaves) untrack(() => { if (open && !busy && connection) { missed = null; void loadRooms(); } }); });
	onMount(() => onAuthSessionCleared(retire));
	onDestroy(retire);

	function pick(next: AiApp) { if (busy || next === app) return; app = next; forget(); void loadRooms(); }

	async function create(event: SubmitEvent) {
		event.preventDefault();
		if (busy || !password) return;
		// Over the desktop app's private tunnel the address is this computer's own; no invite could use it.
		if (isCurrentTailcatProxy()) { password = ''; error = $_('pai.err_tunnel'); return; }
		const place = realm, spent = password, wanted = ticked.map((room) => room.id), work = scope();
		password = ''; busy = true; error = ''; missed = null;
		try {
			const made = await createServerAiConnection({ ...work, app, password: spent, rooms: wanted }, deps, { password: $_('pai.err_password'), signIn: $_('pai.err_signin'), setup: $_('pai.err_setup') });
			if (!work.isCurrent()) return;
			const saved = made.rooms;
			await load();
			if (place !== realm) return;
			if (saved?.kind === 'done') missed = saved.failed.length ? saved.failed : null;
			else if (saved) missed = [];
			choices = {};
		} catch (cause) { if (work.isCurrent()) error = cause instanceof Error ? cause.message : $_('pai.err_setup'); }
		finally { busy = false; }
	}
	async function copy() {
		try { await navigator.clipboard.writeText(invite); copied = true; error = ''; }
		catch { error = $_('pai.err_copy'); }
	}
	async function remove() {
		if (busy || !connection) return;
		if (!confirming) { confirming = true; return; }
		const work = scope();
		busy = true; error = '';
		try {
			await request(work.origin, `/${connection.id}/remove`, 'POST');
			if (work.isCurrent()) { forget(); await load(); }
		} catch { if (work.isCurrent()) error = $_('pai.err_remove'); }
		finally { busy = false; }
	}
	const label = (id: string) => { const room = offered.find((entry) => entry.id === id); return room ? botRoomLabel(room, offered, (key) => $_(key)) : id; };
</script>

<details class="server-ai" bind:open>
	<summary>
		<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
		<strong>{$_('server_ai.title')}</strong>
	</summary>

	{#if open}
		<div class="body">
			{#if !isOwner}
				<p>{$_('server_ai.owner_only')}</p>
			{:else if loadFailed}
				<p class="note problem" role="alert">{$_('server_ai.load_failed')} <button type="button" class="w-btn" onclick={() => void load()}>{$_('bot_rooms.load_again')}</button></p>
			{:else if !connections}
				<p role="status">{$_('server_ai.loading')}</p>
			{:else}
				<div class="row" role="group" aria-label={$_('pai.which')}>
					{#each APPS as entry (entry)}<button type="button" class="w-btn" aria-pressed={app === entry} disabled={busy} onclick={() => pick(entry)}>{entry === 'other' ? $_('pai.other') : aiAppName(entry)}</button>{/each}
				</div>
				{#if connection}
					{#if missed}
						<div class="note problem" role="alert">
							{#if missed.length}
								<p>{$_('server_ai.not_added')}</p>
								<ul>{#each missed as room (room.id)}<li>{label(room.id)}: {$_(`bot_rooms.r_${room.reason}`)}</li>{/each}</ul>
							{:else}<p>{$_('server_ai.rooms_not_sent')}</p>{/if}
						</div>
					{/if}
					{#if (app === 'claude' || app === 'chatgpt') && !reachableFromTheWeb(connection.url)}<p class="note" role="note">{$_('pai.private_address', { values: { app: name } })}</p>{/if}
					<pre>{invite}</pre>
					<div class="row"><button type="button" class="w-btn w-btn--primary" onclick={copy}>{copied ? $_('pai.copied') : $_('pai.copy')}</button><span>{$_('pai.safe')}</span></div>
					<p>
						{#if access}{rooms.length ? $_('server_ai.rooms_now', { values: { rooms: rooms.map((room) => botRoomLabel(room, rooms, (key) => $_(key))).join(', ') } }) : $_('server_ai.no_rooms')}
						{:else}{$_(roomsFailed ? 'server_ai.rooms_unread' : 'bot_rooms.loading')}{/if}
					</p>
					<p>{$_('server_ai.limits')}{#if connection.botName}{' '}{$_('server_ai.called', { values: { name: connection.botName } })}{/if}</p>
					{#if people}<p>{$_('pai.connected')} {people}</p>{/if}
					<div class="row">
						<button type="button" class="w-btn" disabled={busy || !connection.botUserId} onclick={() => connection?.botUserId && botRoomsRequest.set({ id: connection.botUserId, name: connection.botName ?? name })}>{$_('server_ai.change_rooms')}</button>
						<button type="button" class="w-btn" disabled={busy} onclick={remove}>{confirming ? $_('pai.remove_sure', { values: { app: name } }) : $_('pai.remove')}</button>
						{#if confirming}<button type="button" class="w-btn" disabled={busy} onclick={() => (confirming = false)}>{$_('pai.keep')}</button>{/if}
					</div>
				{:else}
					<div id="{uid}-means" class="means"><p>{$_('server_ai.what', { values: { app: name } })}</p><p>{$_('server_ai.limits')}</p></div>
					<form onsubmit={create} aria-busy={busy}>
						<BotRoomList rooms={offered} {choices} onchoose={(next) => (choices = next)} label={$_('server_ai.rooms_label', { values: { app: name } })} describedby="{uid}-means" disabled={busy} />
						<p aria-live="polite">{ticked.length ? $_('bot_rooms.to_add', { values: { rooms: ticked.map((room) => botRoomLabel(room, offered, (key) => $_(key))).join(', ') } }) : $_('server_ai.none_ticked')}</p>
						<label class="field"><span>{$_('pai.password')}</span><input class="w-field" type="password" bind:value={password} autocomplete="current-password" disabled={busy} /></label>
						<button type="submit" class="w-btn w-btn--primary" disabled={busy || !password}>{busy ? $_('tail.connecting') : $_('pai.create')}</button>
					</form>
				{/if}
				{#if error}<p class="note problem" role="alert">{error}</p>{/if}
			{/if}
		</div>
	{/if}
</details>

<style>
	.server-ai { margin-bottom: 18px; border: var(--w-bw, 1px) solid var(--w-line); border-radius: calc(14px * var(--w-rs, 1)); background: var(--w-bg2); font: 400 calc(13.5px * var(--w-fs, 1))/1.5 var(--w-sans); color: var(--w-text); }
	summary { display: flex; align-items: center; gap: 10px; padding: 16px 20px; border-radius: inherit; cursor: pointer; list-style: none; }
	summary strong { font: 600 calc(16px * var(--w-fs, 1))/1.4 var(--w-sans); }
	summary::-webkit-details-marker { display: none; }
	summary:focus-visible { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	summary svg { flex: none; color: var(--w-mute); }
	details[open] > summary svg { transform: rotate(90deg); }
	.body, form, .means { display: grid; gap: 14px; min-width: 0; }
	.means { gap: 8px; }
	.body { padding: 0 20px 20px; }
	p, .row span { margin: 0; color: var(--w-mute); overflow-wrap: anywhere; }
	.row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
	button[aria-pressed='true'] { border-color: var(--w-accent); }
	.field { display: grid; gap: 6px; max-width: 30rem; font-weight: 600; }
	pre { margin: 0; padding: 14px; white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; background: var(--w-bg); border-radius: calc(10px * var(--w-rs, 1)); user-select: all; }
	.note { padding: 10px 12px; border: var(--w-bw, 1px) solid var(--w-line-strong); border-radius: calc(10px * var(--w-rs, 1)); background: var(--w-bg); color: var(--w-text); }
	.problem { border-color: color-mix(in srgb, var(--w-danger) 60%, transparent); color: var(--w-danger); }
	.note p, .note li { color: inherit; }
	ul { margin: 0; padding-inline-start: 18px; }
	form > button { justify-self: start; }
	@media (max-width: 640px) {
		summary { padding: 14px; }
		.body { padding: 0 14px 16px; }
		.row button { min-height: 44px; }
		form > button { justify-self: stretch; min-height: 44px; }
	}
</style>
