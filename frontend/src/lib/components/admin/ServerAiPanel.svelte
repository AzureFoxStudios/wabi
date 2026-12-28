<script lang="ts">
	/**
	 * Server Center › AI: the server owner connects an AI app to the whole server. They pick
	 * the app and type their password once; what comes back is an invite to send. Every room is
	 * chosen to begin with, and the list is there for an owner who wants fewer.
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

	let app = $state<AiApp>('codex');
	/** null while not known. */
	let connections = $state.raw<AiConnection[] | null>(null);
	/** What the server says the chosen app's bot may use; null while not known. */
	let access = $state.raw<BotRoomAccess | null>(null);
	/** null: every room. The owner's own choice once they touch the list. */
	let picked = $state.raw<BotRoomChoices | null>(null);
	/** Which of the app's connections is shown; the first when it is none of them. */
	let shown = $state('');
	/** Making one more for an app that has one. It needs a name of its own. */
	let adding = $state(false), ownName = $state('');
	/** The owner's password, spent on one step-up and never kept. */
	let password = $state('');
	let busy = $state(false), copied = $state(false), confirming = $state(false);
	let error = $state(''), loadFailed = $state(false), roomsFailed = $state(false);
	/** Rooms that were ticked for a new invite and not saved; null when all were. */
	let missed = $state.raw<BotRoomFailure[] | null>(null);
	/** With every room chosen, human spaces are left out as expected and not a problem to report. */
	let humanLeftOut = $state(false);
	let epoch = 0;

	const isOwner = $derived($currentUser?.highestRole === 'owner');
	const realm = $derived(JSON.stringify([$activeServerUrl, $currentUser?.dbUserId ?? null, isOwner]));
	const ofApp = $derived(connections?.filter((entry) => entry.app === app) ?? []);
	const connection = $derived(adding ? null : ofApp.find((entry) => entry.id === shown) ?? ofApp[0] ?? null);
	const name = $derived(aiAppName(app));
	const invite = $derived(connection ? `${$_(`server_ai.invite_${app}`)}\n\n${serverSetupLine(app, connection.url, connection.botName)}\n\n${$_('pai.invite_allow')}` : '');
	const offered = $derived(botRoomList($channels, null));
	const choices = $derived<BotRoomChoices>(picked ?? Object.fromEntries(offered.map((room) => [room.id, true])));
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
	function forget() { password = ''; error = ''; copied = false; confirming = false; missed = null; humanLeftOut = false; roomsFailed = false; access = null; }
	function retire() { epoch++; forget(); adding = false; ownName = ''; connections = null; picked = null; busy = false; loadFailed = false; }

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

	$effect(() => { realm; untrack(() => { retire(); void load(); }); });
	$effect(() => { if ($botRoomsSaves) untrack(() => { if (!busy && connection) { missed = null; void loadRooms(); } }); });
	onMount(() => onAuthSessionCleared(retire));
	onDestroy(retire);

	function pick(next: AiApp) { if (busy || next === app) return; app = next; adding = false; ownName = ''; forget(); void loadRooms(); }
	function show(id: string) { if (busy) return; shown = id; adding = false; ownName = ''; forget(); void loadRooms(); }
	function add() { if (busy) return; adding = true; ownName = ''; picked = null; forget(); epoch++; }

	async function create(event: SubmitEvent) {
		event.preventDefault();
		if (busy || !password || (adding && !ownName.trim())) return;
		// Over the desktop app's private tunnel the address is this computer's own; no invite could use it.
		if (isCurrentTailcatProxy()) { password = ''; error = $_('pai.err_tunnel'); return; }
		const place = realm, everything = picked === null, spent = password, wanted = ticked.map((room) => room.id), work = scope();
		password = ''; busy = true; error = ''; missed = null; humanLeftOut = false;
		try {
			const made = await createServerAiConnection({ ...work, app, name: ownName.trim() || undefined, password: spent, rooms: wanted }, deps, { password: $_('pai.err_password'), signIn: $_('pai.err_signin'), setup: $_('pai.err_setup') });
			if (!work.isCurrent()) return;
			const saved = made.rooms;
			// In the list at once: until it is loaded again the app's first invite would stand here.
			connections = [...(connections ?? []).filter((entry) => entry.id !== made.connection.id), { ...made.connection, botName: made.connection.botName ?? (ownName.trim().replace(/^@/, '') || undefined) }];
			shown = made.connection.id; adding = false; ownName = '';
			await load();
			if (place !== realm) return;
			if (saved?.kind === 'done') {
				humanLeftOut = everything && saved.failed.some((room) => room.reason === 'humanSpace');
				const failed = saved.failed.filter((room) => !everything || room.reason !== 'humanSpace');
				missed = failed.length ? failed : null;
			}
			else if (saved) missed = [];
			picked = null;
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

<section class="sc-panel server-ai" aria-labelledby="{uid}-title">
	<h2 id="{uid}-title">{$_('server_ai.title')}</h2>
		<div class="body">
			<p>{$_('server_ai.shared')}</p>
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
				{#if ofApp.length}
					<div class="row" role="group" aria-label={$_('server_ai.which_one', { values: { app: name } })}>
						{#each ofApp as entry (entry.id)}<button type="button" class="w-btn" aria-pressed={connection?.id === entry.id} disabled={busy} onclick={() => show(entry.id)}>@{entry.botName ?? name}</button>{/each}
						<button type="button" class="w-btn" aria-pressed={adding} disabled={busy} onclick={add}>{$_('server_ai.add_named')}</button>
					</div>
				{/if}
				{#if connection}
					{#if missed}
						<div class="note problem" role="alert">
							{#if missed.length}
								<p>{$_('server_ai.not_added')}</p>
								<ul>{#each missed as room (room.id)}<li>{label(room.id)}: {$_(`bot_rooms.r_${room.reason}`)}</li>{/each}</ul>
							{:else}<p>{$_('server_ai.rooms_not_sent')}</p>{/if}
						</div>
					{/if}
					{#if humanLeftOut}<p class="note" role="status">{$_('server_ai.human_left_out')}</p>{/if}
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
						<button type="button" class="w-btn" disabled={busy} onclick={remove}>{confirming ? $_('pai.remove_sure', { values: { app: connection.botName ? `@${connection.botName}` : name } }) : $_('pai.remove')}</button>
						{#if confirming}<button type="button" class="w-btn" disabled={busy} onclick={() => (confirming = false)}>{$_('pai.keep')}</button>{/if}
					</div>
				{:else}
					<div id="{uid}-means" class="means"><p>{$_('server_ai.what', { values: { app: name } })}</p><p>{$_('server_ai.limits')}</p></div>
					<form onsubmit={create} aria-busy={busy}>
						<details class="which">
							<summary>{ticked.length === offered.length ? $_('server_ai.all_rooms', { values: { count: offered.length } }) : $_('server_ai.some_rooms', { values: { count: ticked.length, all: offered.length } })} <span>{$_('server_ai.change')}</span></summary>
							<div class="row"><button type="button" class="w-btn" disabled={busy} onclick={() => (picked = null)}>{$_('server_ai.tick_all')}</button><button type="button" class="w-btn" disabled={busy} onclick={() => (picked = {})}>{$_('server_ai.tick_none')}</button></div>
						<BotRoomList rooms={offered} {choices} onchoose={(next) => (picked = next)} label={$_('server_ai.rooms_label', { values: { app: name } })} describedby="{uid}-means" disabled={busy} />
						</details>
						{#if !ticked.length}<p role="status">{$_('server_ai.none_ticked')}</p>{/if}
						<label class="field"><span>{$_(adding ? 'server_ai.name' : 'server_ai.name_optional')}</span><input class="w-field" bind:value={ownName} maxlength="32" autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="{uid}-name" disabled={busy} /></label>
						<p id="{uid}-name">{$_('server_ai.name_why')}</p>
						<label class="field"><span>{$_('pai.password')}</span><input class="w-field" type="password" bind:value={password} autocomplete="current-password" disabled={busy} /></label>
						<button type="submit" class="w-btn w-btn--primary" disabled={busy || !password || (adding && !ownName.trim())}>{busy ? $_('tail.connecting') : $_('pai.create')}</button>
					</form>
				{/if}
				{#if error}<p class="note problem" role="alert">{error}</p>{/if}
			{/if}
		</div>
</section>

<style>
	.body, form, .means { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; min-width: 0; }
	.means { gap: 6px; }
	p, li, .row span { margin: 0; color: var(--w-mute); font: var(--w-t-small); overflow-wrap: anywhere; }
	.row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
	button[aria-pressed='true'] { border-color: var(--w-sig); background: var(--w-raise); }
	.which summary { padding: 6px 0; font: var(--w-t-label); cursor: pointer; }
	.which summary span { color: var(--w-accent); font-weight: 400; text-decoration: underline; }
	.which summary:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
	.which > .row { margin: 8px 0 12px; }
	.field { display: grid; gap: 6px; max-width: 30rem; font: var(--w-t-label); }
	/* The invite is copied whole, so one click takes all of it. */
	pre { margin: 0; padding: 12px 14px; border: var(--w-bw) solid var(--w-line); border-radius: var(--radius-md); background: var(--w-sink); font: var(--w-t-small); white-space: pre-wrap; overflow-wrap: anywhere; user-select: all; }
	.note { padding: 2px 0 2px 12px; border-left: 2px solid var(--w-line-strong); color: var(--w-text); }
	.problem { border-color: var(--w-danger); color: var(--w-danger); }
	.note p, .note li { color: inherit; }
	ul { margin: 0; padding-inline-start: 18px; }
	form > button { justify-self: start; }
	@media (max-width: 640px) {
		.which summary { padding: 12px 0; }
		.row button { min-height: 44px; }
		form > button { justify-self: stretch; min-height: 44px; }
	}
</style>
