<script lang="ts">
	/**
	 * One AI of this member (Settings › My AI): how it stands, its pause, the AI app that works as
	 * it, its rooms and who may call it. Every control sends one request and then shows what the
	 * server says; a control that the server would refuse is not offered. Controls stay focusable
	 * while something is saved, so the keyboard keeps its place.
	 */
	import { onMount, tick, untrack } from 'svelte';
	import { _, currentLocale } from '$lib/i18n';
	import { opensWhen } from '$lib/actions/opensWhen';
	import { AI_APPS, aiAppName, forSmallModel, madeElsewhere, reachableFromTheWeb, serverSetupLine, type AiApp } from '$lib/aiConnections';
	import { botRoomLabel } from '$lib/botRoomList';
	import { requestStepupToken } from '$lib/api/stepup';
	import { confirmAction, promptPassword } from '$lib/confirm';
	import { computerLine, likelyApp, myAiState, readConnection, readConnections, readMyAiLog, readMyAiRooms, WAKE_ROWS, type MyAi, type MyAiAnswer, type MyAiConnection, type MyAiRoom, type MyAiRooms, type Wake } from '$lib/myAi';
	import { myAiProblem } from '$lib/myAiProblem';
	import { isCurrentTailcatProxy } from '$lib/tailcatConnection';
	import Icon from '../ui/Icon.svelte';
	import Segmented from '../ui/Segmented.svelte';
	import Switch from '../ui/Switch.svelte';
	import MyAiLog from './MyAiLog.svelte';

	type Work = {
		server: string;
		here: () => boolean;
		place: () => Promise<{ server: string; token: string | null } | null>;
		send: (path: string, body?: object, proof?: string) => Promise<MyAiAnswer | null>;
	};
	let { ai, me, allPaused, aisMayTalk, startOpen, scope, reload }: {
		ai: MyAi;
		me: number | null;
		allPaused: boolean;
		aisMayTalk: boolean | null;
		startOpen: boolean;
		scope: () => Work;
		reload: () => Promise<void>;
	} = $props();

	const uid = $props.id();
	const SEARCH_FROM = 9;
	const APPS: AiApp[] = [...AI_APPS.map((entry) => entry.id), 'other'];
	type Part = 'pause' | 'app' | 'rooms' | 'wake';

	let open = $state(untrack(() => startOpen));
	let note = $state<{ part: Part; text: string; error: boolean } | null>(null);
	let busy = $state<Part | null>(null);

	let connections = $state.raw<MyAiConnection[] | null>(null);
	let connectionsProblem = $state<'part_failed' | 'part_old' | null>(null);
	/** The member's own computer has one program, and nobody calls it in chat. */
	const computer = $derived(ai.computer);
	let app = $state<AiApp>(untrack(() => (ai.computer ? 'other' : likelyApp(ai.username))));
	let addressField = $state<HTMLInputElement | null>(null);
	/** Another app with a small model in it: same address, with the short list asked for. */
	let small = $state(false);

	let rooms = $state.raw<MyAiRooms | null>(null);
	let roomsProblem = $state<'part_failed' | 'part_old' | null>(null);
	let search = $state('');

	let wake = $state<Wake>({ ...untrack(() => ai.wake) });
	let wakeSetByOwner = $state(false);

	const bot = $derived(ai.botUserId as number);
	const status = $derived(myAiState(ai, allPaused));
	const works = $derived(status === 'on');
	const shownApp = (id: string) => (computer ? $_('my_ai.computer_program') : id === 'other' ? $_('my_ai.app_other') : aiAppName(id));
	const connection = $derived(connections?.find((entry) => entry.app === app) ?? null);
	const originOf = (server: string) => new URL(server || location.origin, location.origin).origin;
	/** Where an address leads, when that is not where the member is: the server may have moved. */
	const elsewhere = (entry: MyAiConnection) => (isCurrentTailcatProxy() ? null : madeElsewhere(entry.url, originOf(scope().server)));
	const away = $derived(connection && works ? elsewhere(connection) : null);
	const line = $derived(!connection ? '' : computer ? computerLine(connection.url) : serverSetupLine(connection.app, small && app === 'other' ? forSmallModel(connection.url) : connection.url, ai.username));
	const inRooms = $derived(rooms?.open.filter((room) => room.here).length ?? 0);
	const found = $derived.by(() => {
		const wanted = search.trim().replace(/^#/, '').toLowerCase();
		return rooms?.open.filter((room) => room.name.toLowerCase().includes(wanted)) ?? [];
	});
	const day = (ms: number) => new Date(ms).toLocaleDateString($currentLocale || undefined, { dateStyle: 'medium' });
	const say = (key: string, values: Record<string, string> = {}) => $_(`my_ai.${key}`, { values: { ai: ai.username, ...values } });
	/** A text and a voice room may share a name; then the kind is said too. */
	const named = $derived([...(rooms?.open ?? []), ...(rooms?.closed ?? [])].map((room) => ({ id: room.id, name: room.name, type: room.kind })));
	const roomLabel = (room: MyAiRoom) => botRoomLabel({ id: room.id, name: room.name, type: room.kind }, named, (key) => $_(key));
	/** Where the AI is and still can do nothing, or only read. */
	function roomNote(room: MyAiRoom): string {
		if (room.why) return say(room.why === 'no_writing' ? 'rooms_stuck_write' : 'rooms_stuck', { why: $_(`my_ai.why_${room.why}`) });
		return room.kind === 'announcement' ? $_('my_ai.rooms_announcement') : '';
	}
	function tell(part: Part, answer: MyAiAnswer, done: string): boolean {
		const ok = answer.kind === 'ok';
		note = { part, text: ok ? done : myAiProblem($_, answer), error: !ok };
		return ok;
	}

	// ---------------------------------------------------------------------------- reading
	/** The latest question of each kind; an older answer that comes late is dropped. */
	const asked = { connections: 0, rooms: 0, wake: 0 };
	async function loadConnections(): Promise<void> {
		const ticket = ++asked.connections;
		const answer = await scope().send(`connections?botUserId=${bot}`);
		if (!answer || ticket !== asked.connections) return;
		const read = answer.kind === 'ok' ? readConnections(answer.data) : null;
		connectionsProblem = read ? null : answer.kind === 'old' ? 'part_old' : 'part_failed';
		// The first time, show the app that is there already.
		if (read?.length && !connections) app = read[0].app;
		connections = read;
	}
	async function loadRooms(): Promise<void> {
		const ticket = ++asked.rooms;
		const answer = await scope().send(`rooms?botUserId=${bot}`);
		if (!answer || ticket !== asked.rooms) return;
		rooms = answer.kind === 'ok' ? readMyAiRooms(answer.data) : null;
		roomsProblem = rooms ? null : answer.kind === 'old' ? 'part_old' : 'part_failed';
	}
	/** Whether the last to change who may call it was the owner stands in the log; if it cannot be read, nothing is claimed. */
	async function loadWakeAuthor(): Promise<void> {
		const ticket = ++asked.wake;
		const answer = await scope().send(`audit?botUserId=${bot}&limit=1`);
		if (answer && ticket === asked.wake) wakeSetByOwner = answer.kind === 'ok' && readMyAiLog(answer.data)?.wakeSetByOwner === true;
	}
	function loadAll(): void { void loadConnections(); void loadRooms(); void loadWakeAuthor(); }
	// Also after "Check again", which brings a new `ai`; what the server says replaces what is on screen.
	$effect(() => { ai; untrack(() => { if (!savingWake) wake = { ...ai.wake }; if (open) loadAll(); }); });
	// Back from the Allow page in another tab or window: the app may be signed in now.
	onMount(() => {
		const back = () => { if (open && !document.hidden && busy === null) void loadConnections(); };
		window.addEventListener('focus', back);
		return () => window.removeEventListener('focus', back);
	});
	function toggle(): void {
		open = !open;
		note = null;
		if (open) loadAll();
	}

	// ---------------------------------------------------------------------------- pause
	async function pause(): Promise<void> {
		if (busy) return;
		const work = scope();
		busy = 'pause';
		note = null;
		const answer = await work.send('pause', { botUserId: bot, paused: true });
		if (!answer) return;
		await reload();
		if (!work.here()) return;
		busy = null;
		tell('pause', answer, say('paused_done'));
	}
	async function resume(): Promise<void> {
		if (busy) return;
		const work = scope();
		note = null;
		let problem = '';
		for (;;) {
			const password = await promptPassword({
				title: say('resume_title'), body: [problem, say(ai.pausedByOwner ? 'resume_body_other' : allPaused ? 'resume_body_all' : 'resume_body')].filter(Boolean).join(' '),
				label: $_('my_ai.password'), confirm: $_('my_ai.resume_confirm'), cancel: $_('common.cancel')
			});
			if (!password || !work.here()) return;
			busy = 'pause';
			const at = await work.place();
			if (!at) return;
			let proof: string;
			try {
				if (!at.token) throw new Error('signed out');
				proof = await requestStepupToken(at.server, at.token, password);
			} catch (cause) {
				if (!work.here()) return;
				busy = null;
				const failure = cause as { status?: number; passwordWait?: boolean; message?: string };
				if (failure.passwordWait) problem = failure.message ?? '';
				else if (failure.status === 401 && /invalid password/i.test(failure.message ?? '')) problem = $_('my_ai.password_wrong');
				else { note = { part: 'pause', text: $_(failure.status === 401 || !at.token ? 'my_ai.view_signed_out' : 'my_ai.failed'), error: true }; return; }
				continue;
			}
			const answer = await work.send('pause', { botUserId: bot, paused: false }, proof);
			if (!answer) return;
			if (answer.kind === 'password') { busy = null; problem = $_('my_ai.password_again'); continue; }
			await reload();
			if (!work.here()) return;
			busy = null;
			tell('pause', answer, say('resumed_done'));
			return;
		}
	}

	// ---------------------------------------------------------------------------- the AI app
	async function makeAddress(): Promise<void> {
		if (busy || !works) return;
		// Over the desktop app's private tunnel the address is this computer's own; no app could use it.
		if (isCurrentTailcatProxy()) { note = { part: 'app', text: $_('pai.err_tunnel'), error: true }; return; }
		const work = scope();
		busy = 'app';
		note = null;
		const answer = await work.send('connect', { botUserId: bot, app, origin: originOf(work.server) });
		if (!answer) return;
		const made = answer.kind === 'ok' ? readConnection(answer.data) : null;
		if (made) connections = [...(connections ?? []).filter((entry) => entry.app !== made.app), made];
		else tell('app', answer.kind === 'ok' ? { kind: 'unsure' } : answer, '');
		await loadConnections();
		if (!work.here()) return;
		busy = null;
		await tick();
		if (made) addressField?.focus();
	}
	async function signOut(entry: MyAiConnection): Promise<void> {
		if (busy) return;
		const work = scope(), name = shownApp(entry.app);
		note = null;
		const agreed = await confirmAction({ title: say('app_out_title', { app: name }), body: say('app_out_body', { app: name }), confirm: $_('my_ai.app_out_confirm'), cancel: $_('common.cancel'), danger: true });
		if (!agreed || !work.here()) return;
		busy = 'app';
		const answer = await work.send('disconnect', { botUserId: bot, connectionId: entry.id });
		if (!answer) return;
		await loadConnections();
		if (!work.here()) return;
		busy = null;
		tell('app', answer, say('app_out_done', { app: name }));
		await tick();
		// Its row is gone: keep the focus in this part.
		document.getElementById(`${uid}-app-title`)?.focus();
	}
	async function copy(): Promise<void> {
		try {
			await navigator.clipboard.writeText(line);
			note = { part: 'app', text: $_('my_ai.copied'), error: false };
		} catch {
			// Plain http has no clipboard access: leave it selected so it can be copied by hand.
			addressField?.select();
			note = { part: 'app', text: $_('pai.err_copy'), error: true };
		}
	}

	// ---------------------------------------------------------------------------- rooms
	/** One room at a time, in the order they were ticked. */
	let line_up: Promise<void> = Promise.resolve();
	let waiting = 0;
	/** What was refused since the first of the rooms that are waiting. */
	let refusals: string[] = [];
	/** The boxes that were clicked; they are set to what the server lists once nothing is waiting. */
	const clicked = new Map<string, HTMLInputElement>();
	function place(room: MyAiRoom, box: HTMLInputElement): void {
		const work = scope(), allow = box.checked;
		if (!waiting) refusals = [];
		waiting += 1;
		clicked.set(room.id, box);
		// A list asked for before this click would undo it on screen, and turn the next click around.
		asked.rooms += 1;
		busy = 'rooms';
		note = null;
		line_up = line_up.then(async () => {
			const answer = await work.send('channel-access', { botUserId: bot, channelId: room.id, allow });
			waiting -= 1;
			if (!answer) return;
			const ok = tell('rooms', answer, say(allow ? 'room_in' : 'room_out', { room: room.name }));
			if (!ok) {
				refusals.push(`#${room.name}: ${note?.text ?? ''}`);
			}
			// One that works does not hide one that was refused before it.
			if (refusals.length) note = { part: 'rooms', text: [...refusals, ok ? note?.text : ''].filter(Boolean).join(' '), error: true };
			if (waiting) return;
			// What it says afterwards is the server's word.
			await loadRooms();
			// Clicked again meanwhile: that one looks after what comes next.
			if (waiting) return;
			for (const [id, one] of clicked) one.checked = rooms?.open.some((entry) => entry.id === id && entry.here) ?? false;
			clicked.clear();
			if (busy === 'rooms') busy = null;
		});
	}

	// ---------------------------------------------------------------------------- who may call it
	let savingWake = false;
	async function saveWake(): Promise<void> {
		// A second change while the first is on its way goes with the next round.
		if (savingWake || WAKE_ROWS.every((row) => wake[row] === ai.wake[row])) return;
		const work = scope();
		savingWake = true;
		busy = 'wake';
		note = null;
		let answer: MyAiAnswer | null;
		// Only what the member changed is sent: the owner may have closed something meanwhile.
		let known = { ...ai.wake };
		let changed = WAKE_ROWS.filter((row) => wake[row] !== known[row]);
		do {
			const sent = { ...wake };
			answer = await work.send('wake', { botUserId: bot, ...Object.fromEntries(changed.map((row) => [row, sent[row]])) });
			known = sent;
			changed = WAKE_ROWS.filter((row) => wake[row] !== known[row]);
		} while (answer?.kind === 'ok' && changed.length);
		savingWake = false;
		if (!answer) return;
		await reload();
		if (!work.here()) return;
		busy = null;
		tell('wake', answer, $_('my_ai.saved'));
	}
</script>

{#snippet news(part: Part)}
	<div class="news" aria-live="polite">
		{#if busy === part}<p>{$_('my_ai.working')}</p>
		{:else if note?.part === part}<p class:is-error={note.error} role={note.error ? 'alert' : undefined}>{note.text}</p>{/if}
	</div>
{/snippet}
{#snippet problemLine(problem: 'part_failed' | 'part_old', again: () => Promise<void>)}
	<p class="is-error" role="alert">{$_(`my_ai.${problem}`)}{#if problem === 'part_failed'} <button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={() => void again()}>{$_('my_ai.retry')}</button>{/if}</p>
{/snippet}

<section class="settings-block ai" aria-labelledby="{uid}-name">
	<h3 class="settings-block__title"><button type="button" class="w-disclosure" aria-expanded={open} aria-controls="{uid}-body" onclick={toggle}><Icon name="chevRight" size={16} /><bdi id="{uid}-name">{ai.username}</bdi></button></h3>
	<p class="state" class:is-stopped={!works}><span class={['w-dot', works ? 'w-dot--ok' : status === 'off' ? 'w-dot--off' : 'w-dot--warn']}></span><span>{$_(`my_ai.state_${status}`)}</span></p>
	<div id="{uid}-body" class="body" hidden={!open}>
		{#if ai.note}<p class="said"><bdi>{ai.note}</bdi></p>{/if}

		{#if status !== 'off'}
			<div class="w-srows">
				<div class="w-srow">
					<div class="w-srow__text">
						<p class="w-srow__label">{$_('my_ai.pause_label')}</p>
						<p class="w-srow__hint" id="{uid}-pause-hint">{$_('my_ai.pause_hint')}</p>
					</div>
					<div class="w-srow__control">
						{#if ai.pausedByKeeper}<button type="button" class="w-btn" aria-label={say('resume_name')} aria-describedby="{uid}-pause-hint" aria-disabled={busy !== null} onclick={() => void resume()}>{$_('my_ai.resume')}</button>
						{:else}<button type="button" class="w-btn" aria-label={say('pause_name')} aria-describedby="{uid}-pause-hint" aria-disabled={busy !== null} onclick={() => void pause()}>{$_('my_ai.pause')}</button>{/if}
					</div>
				</div>
			</div>
			{@render news('pause')}
		{/if}

		<div class="part" role="group" aria-labelledby="{uid}-app-title">
			<h4 id="{uid}-app-title" tabindex="-1">{$_(computer ? 'my_ai.computer_program' : 'my_ai.app_title')}</h4>
			{#if connectionsProblem}{@render problemLine(connectionsProblem, loadConnections)}
			{:else if !connections}<p role="status">{$_('my_ai.log_loading')}</p>
			{:else}
				{#if connections.length}
					<ul class="apps">
						{#each connections as entry (entry.id)}
							{@const name = shownApp(entry.app)}
							{@const at = elsewhere(entry)?.at}
							<li>
								<span>{entry.signedIn.length ? say('app_signed_in', { app: name, date: day(entry.signedIn[0].since * 1000) }) : say('app_not_yet', { app: name })}{#if at}{' · '}{$_('ai_list.at', { values: { address: at } })}{/if}</span>
								<button type="button" class="w-btn w-btn--sm" aria-label={say('app_out_name', { app: name })} aria-disabled={busy !== null} onclick={() => void signOut(entry)}>{$_('my_ai.app_out')}</button>
							</li>
						{/each}
					</ul>
				{:else}<p>{say(computer ? 'computer_none' : 'app_none')}</p>{/if}
				<p>{ai.lastUsedAt ? say('used', { date: new Date(ai.lastUsedAt / 1000).toLocaleString($currentLocale || undefined, { dateStyle: 'medium', timeStyle: 'short' }) }) : $_('my_ai.not_used')}</p>

				{#if works || connections.length}
					{#if !computer}<div class="pick">
						<p id="{uid}-pick" class="w-label">{$_('my_ai.app_pick')}</p>
						<Segmented mode="pressed" labelledby="{uid}-pick" options={APPS.map((entry) => ({ value: entry, label: shownApp(entry) }))} bind:value={app} onchange={() => { note = null; }} />
					</div>{/if}
					{#if connection}
						{#if away}
							<p class="held" role="note">{say('app_away', away)}</p>
							<div><button type="button" class="w-btn w-btn--primary" aria-disabled={busy !== null} onclick={() => void makeAddress()}>{$_('my_ai.app_move')}</button></div>
						{/if}
						<details use:opensWhen={!connection.signedIn.length && !away}>
						<summary class="w-disclosure" id="{uid}-steps"><Icon name="chevRight" size={16} />{computer ? $_('my_ai.computer_steps') : say('app_steps', { app: shownApp(app) })}</summary>
						{#if (app === 'claude' || app === 'chatgpt') && !reachableFromTheWeb(connection.url)}<p role="note">{$_('pai.private_address', { values: { app: shownApp(app) } })}</p>{/if}
						<ol aria-labelledby="{uid}-steps">
							{#if computer}<li>{$_('my_ai.step_computer_needs')}</li>{/if}
							<li>
								{$_(computer ? 'my_ai.step_computer' : `my_ai.step_${app}`)}
								{#if app === 'other' && !computer}
									<label class="small"><input type="checkbox" class="w-check" bind:checked={small} aria-describedby="{uid}-small" />{$_('pai.small')}</label>
									<p id="{uid}-small" class="small-hint">{$_('pai.small_hint')}</p>
								{/if}
								<div class="address">
									<input class="w-field" type="text" readonly value={line} bind:this={addressField} aria-label={say('app_address', { app: shownApp(app) })} onfocus={(event) => event.currentTarget.select()} />
									<button type="button" class="w-btn" onclick={() => void copy()}>{$_('my_ai.copy')}</button>
								</div>
							</li>
							<li>{$_(computer ? 'my_ai.step_computer_allow' : 'my_ai.step_allow')}</li>
							<li>{$_('my_ai.step_back')}</li>
						</ol>
						<p>{$_(computer ? 'my_ai.computer_safe' : 'my_ai.app_safe')} {$_('my_ai.app_again')}</p>
						</details>
					{:else if !works}<p>{$_('my_ai.app_stopped')}</p>
					{:else}
						<div><button type="button" class="w-btn w-btn--primary" aria-disabled={busy !== null} onclick={() => void makeAddress()}>{$_('my_ai.app_get')}</button></div>
					{/if}
				{:else}<p>{$_('my_ai.app_stopped')}</p>{/if}
			{/if}
			{@render news('app')}
		</div>

		{#if status !== 'off'}
		<div class="part" role="group" aria-labelledby="{uid}-rooms-title">
			<h4 id="{uid}-rooms-title">{$_('my_ai.rooms_title')}</h4>
			<p id="{uid}-rooms-hint">{$_(computer ? 'my_ai.computer_rooms' : 'my_ai.rooms_hint')}</p>
			{#if roomsProblem}{@render problemLine(roomsProblem, loadRooms)}
			{:else if !rooms}<p role="status">{$_('my_ai.log_loading')}</p>
			{:else}
				{#if !rooms.mayPlace}<p class="held" role="note">{$_('my_ai.rooms_off')}</p>{/if}
				<p>{$_('my_ai.rooms_count', { values: { count: inRooms } })}</p>
				{#if !rooms.open.length}<p>{$_('my_ai.rooms_none')}</p>
				{:else}
					{#if rooms.open.length >= SEARCH_FROM}<input class="w-field search" type="search" bind:value={search} placeholder={$_('my_ai.rooms_search')} aria-label={$_('my_ai.rooms_search')} />{/if}
					<div class="rooms" role="group" aria-labelledby="{uid}-rooms-title" aria-describedby="{uid}-rooms-hint">
						{#each found as room (room.id)}
							{@const more = roomNote(room)}
							<label>
								<input type="checkbox" class="w-check" checked={room.here} disabled={!room.here && !rooms.mayPlace} aria-labelledby="{uid}-r-{room.id}" aria-describedby={more ? `${uid}-m-${room.id}` : undefined} onchange={(event) => place(room, event.currentTarget)} />
								<span><b id="{uid}-r-{room.id}">{roomLabel(room)}</b>{#if more}<small id="{uid}-m-{room.id}">{more}</small>{/if}</span>
							</label>
						{:else}<p role="status">{$_('my_ai.rooms_no_match')}</p>{/each}
					</div>
				{/if}
				{#if rooms.closed.length}
					<details>
						<summary class="w-disclosure"><Icon name="chevRight" size={16} />{$_('my_ai.rooms_closed', { values: { count: rooms.closed.length } })}</summary>
						<ul class="closed">{#each rooms.closed as room (room.id)}<li><b>{roomLabel(room)}</b><small>{$_(`my_ai.why_${room.why}`)}</small></li>{/each}</ul>
					</details>
				{/if}
			{/if}
			{@render news('rooms')}
		</div>

		{#if !computer}
		<div class="part" role="group" aria-labelledby="{uid}-wake-title">
			<h4 id="{uid}-wake-title">{$_('my_ai.wake_title')}</h4>
			<p>{say('wake_hint')}</p>
			{#if aisMayTalk === false}<p class="held" role="note">{$_('my_ai.wake_talk_off')}</p>{/if}
			{#if wakeSetByOwner}<p class="held" role="note">{$_('my_ai.wake_owner')}</p>{/if}
			<div class="w-srows">
				{#each WAKE_ROWS as row (row)}
					<div class="w-srow">
						<div class="w-srow__text">
							<p class="w-srow__label" id="{uid}-w-{row}">{$_(`my_ai.wake_${row}`)}</p>
							<p class="w-srow__hint" id="{uid}-wh-{row}">{$_(`my_ai.wake_${row}_hint`)}</p>
						</div>
						<div class="w-srow__control"><Switch labelledby="{uid}-w-{row}" describedby="{uid}-wh-{row}" bind:checked={wake[row]} onchange={() => void saveWake()} /></div>
					</div>
				{/each}
			</div>
			<p>{$_('my_ai.wake_guests')}</p>
			{@render news('wake')}
		</div>
		{/if}
		{/if}

		<div class="part"><MyAiLog botUserId={bot} {me} {scope} /></div>
	</div>
</section>

<style>
	/* One AI is a section between rules, not a box; its parts are divided the same way. */
	h3 .w-disclosure { min-height: 44px; height: auto; padding: 0; font: inherit; }
	h3 bdi { min-width: 0; overflow-wrap: anywhere; }
	h4 { margin: 0; color: var(--w-text); font: var(--w-t-label); }
	h4:focus { outline: none; }
	p:not(:global(.w-srow__label), :global(.w-label)) { margin: 0; color: var(--w-mute); font: var(--w-t-small); overflow-wrap: anywhere; }
	.state { display: flex; align-items: baseline; gap: 8px; padding-inline-start: 24px; }
	.state > .w-dot { flex: none; }
	p.is-stopped, p.held { color: var(--w-text); }
	/* Something the owner decided stands beside a rule, not in bold. */
	.held { padding: 2px 0 2px 12px; border-inline-start: 2px solid var(--w-warn); }
	p.is-error { color: var(--w-danger); }
	.body { display: grid; margin-top: 12px; }
	.body[hidden] { display: none; }
	.body > * { min-width: 0; }
	.said { white-space: pre-line; padding-inline-start: 12px; border-inline-start: 2px solid var(--w-line-strong); }
	.body > .said { margin-bottom: 16px; }
	.body > .news { padding-top: 10px; }
	.part { display: grid; gap: 12px; padding: 20px 0; }
	.part + .part { border-top: var(--w-bw) solid var(--w-line); }
	.part:last-child { padding-block: 8px; border-bottom: var(--w-bw) solid var(--w-line); }
	.part > * { min-width: 0; }
	.news:not(:has(p)) { display: none; }
	.pick { min-width: 0; margin-top: 4px; }
	summary { list-style: none; }
	ol { display: grid; gap: 8px; margin: 4px 0 12px; padding-inline-start: 1.4em; color: var(--w-text); font: var(--w-t-small); }
	ol li { min-width: 0; padding-inline-start: 4px; }
	.address { display: flex; gap: 8px; margin-top: 8px; }
	.small { display: flex; align-items: flex-start; gap: 10px; width: fit-content; max-width: 100%; margin-top: 8px; cursor: pointer; }
	.small-hint { padding-inline-start: 26px; }
	.address input { flex: 1; min-width: 0; font: var(--w-t-mono); }
	.apps, .closed { display: grid; gap: 8px; margin: 0; padding: 0; list-style: none; }
	.apps li { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 12px; }
	.apps span { min-width: 0; flex: 1 1 12rem; }
	.rooms { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 230px), 1fr)); gap: 0 16px; max-height: 24rem; margin-inline-start: -8px; overflow-y: auto; }
	.rooms label { display: flex; align-items: flex-start; gap: 10px; min-width: 0; padding: 8px; border-radius: var(--radius-md); cursor: pointer; }
	.rooms label:hover { background: var(--w-raise); }
	.rooms label:has(:focus-visible) { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	.rooms label:has(:disabled) { cursor: default; opacity: 0.6; }
	.w-check { margin-top: 2px; }
	.rooms span, .closed li { display: grid; min-width: 0; overflow-wrap: anywhere; }
	b { color: var(--w-text); font: var(--w-t-ui); }
	small { color: var(--w-mute); font: var(--w-t-small); }
	.search { max-width: 30rem; }
	.closed { padding: 4px 0 4px 24px; }
	@media (max-width: 640px) {
		.rooms label { align-items: center; min-height: 44px; box-sizing: border-box; }
		.w-check { margin-top: 0; }
		.pick > :global(.w-seg) { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
		.pick > :global(.w-seg > button) { height: 44px; }
		.small { align-items: center; min-height: 44px; }
		.address { flex-direction: column; }
		.address input { flex: none; min-height: 44px; }
	}
</style>
