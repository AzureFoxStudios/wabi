<script lang="ts">
	/**
	 * Server Center › AI and bots: every AI, every bot and every address that posts on this server, one
	 * row each, with a + that makes another, a … for its settings and a − that ends it. The row of an AI
	 * is there from the moment its invite is made, and says so while nobody has signed in with it. The
	 * server says when something changed, whoever did it and wherever. Only the owner sees this.
	 */
	import { onDestroy, onMount, tick, untrack } from 'svelte';
	import { _, currentLocale } from '$lib/i18n';
	import { madeElsewhere } from '$lib/aiConnections';
	import { listReader, onAiListNews } from '$lib/aiListNews';
	import { ago, aiState, disconnectAi, loadAis, type Ai, type AiList } from '$lib/aiList';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import { requestStepupToken } from '$lib/api/stepup';
	import { authSessionGeneration, getAuthToken, onSignedOutHere } from '$lib/authSession';
	import type { BotRoomDeps } from '$lib/botRoomAccess';
	import { confirmAction } from '$lib/confirm';
	import { askAndDecide } from '$lib/ownerAiDecision';
	import type { JustMade } from '$lib/ordinaryBots';
	import { activeServerUrl } from '$lib/serverUrl';
	import { currentUser } from '$lib/socket';
	import { isCurrentTailcatProxy } from '$lib/tailcatConnection';
	import Icon from '../ui/Icon.svelte';
	import AiConnectForm from './AiConnectForm.svelte';
	import AiSettings from './AiSettings.svelte';
	import MakeBotForm from './MakeBotForm.svelte';

	const uid = $props.id();

	let list = $state.raw<AiList | null>(null);
	let now = $state(Date.now() / 1000);
	let adding = $state(false), busy = $state(false);
	let pick = $state<'ai' | 'bot' | 'address' | null>(null);
	let openId = $state<number | null>(null), unsaved = $state(false);
	/** What is shown only once stays here until its row is closed, so a list that fails to load does not lose it. */
	let fresh = $state.raw<JustMade | null>(null);
	let note = $state<{ text: string; error: boolean } | null>(null);
	let news = $state<HTMLElement | null>(null);
	let epoch = 0;

	const isOwner = $derived($currentUser?.highestRole === 'owner');
	const me = $derived($currentUser?.dbUserId ?? null);
	/** Changes only with the server, the account or its rank, not with every profile update. */
	const realm = $derived(JSON.stringify([$activeServerUrl, me, isOwner]));
	const ais = $derived(list?.view === 'ready' ? list.ais : []);

	const deps: BotRoomDeps = {
		refresh: (server) => ensureFreshAccessToken(server),
		token: (server) => getAuthToken(server),
		stepup: requestStepupToken,
		fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(30_000) }),
		wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		now: () => Date.now()
	};
	/** The server, account and visit this work belongs to, taken before anything is awaited. */
	function work() {
		const origin = $activeServerUrl, before = realm, generation = authSessionGeneration(origin);
		return { origin, isCurrent: () => isOwner && before === realm && generation === authSessionGeneration(origin) };
	}

	/** `quiet`: nobody asked, so a failure leaves the table as it is. */
	async function read(quiet: boolean): Promise<void> {
		if (!isOwner) return;
		const ticket = ++epoch, mine = work();
		await ensureFreshAccessToken(mine.origin).catch(() => undefined);
		const token = getAuthToken(mine.origin);
		const found: AiList = token ? await loadAis({ server: mine.origin, token }) : { view: 'error' };
		if (ticket !== epoch || !mine.isCurrent() || (quiet && found.view !== 'ready')) return;
		list = found;
		now = Date.now() / 1000;
		if (found.view === 'ready' && !found.ais.some((ai) => ai.id === openId)) { openId = null; unsaved = false; }
	}
	const { now: load, hear } = listReader(read);
	function clear(): void { epoch += 1; list = null; adding = false; pick = null; busy = false; openId = null; fresh = null; note = null; }
	$effect(() => { realm; untrack(() => { clear(); void load(); }); });
	onMount(() => onAiListNews(() => void hear()));
	onMount(() => onSignedOutHere(clear));
	// "Used 5 minutes ago" grows older by itself. This asks nobody.
	onMount(() => { const clock = setInterval(() => (now = Date.now() / 1000), 30_000); return () => clearInterval(clock); });
	onDestroy(clear);

	async function say(text: string, error = false): Promise<void> {
		note = { text, error };
		await tick();
		news?.focus();
	}
	/** False when the owner stays with what is not saved yet. */
	async function leave(): Promise<boolean> {
		const ai = ais.find((entry) => entry.id === openId);
		if (ai && unsaved && !(await confirmAction({ title: $_('bot_rooms.discard_title', { values: { name: ai.shown } }), body: $_('ai_list.discard_body'), confirm: $_('bot_rooms.discard'), cancel: $_('common.cancel') }))) return false;
		openId = null; unsaved = false; fresh = null;
		return true;
	}
	async function toggle(ai: Ai): Promise<void> {
		const opening = openId !== ai.id;
		if (busy || !(await leave())) return;
		note = null; adding = false;
		if (opening) openId = ai.id;
	}
	async function add(): Promise<void> {
		if (busy || (!adding && !(await leave()))) return;
		note = null; adding = !adding; pick = null;
	}
	async function made(now: JustMade): Promise<void> {
		fresh = now;
		await load();
		adding = false; pick = null; openId = now.id;
		await tick();
		document.getElementById(`${uid}-${now.id}`)?.focus();
	}

	/** A member's own AI: pause it, let it go on, or end it for good. */
	async function decide(ai: Ai, kind: 'pause' | 'resume' | 'retire'): Promise<void> {
		if (busy) return;
		const mine = work(), keeper = ai.keeper;
		note = null;
		const said = await askAndDecide({ server: mine.origin, here: mine.isCurrent }, { kind, botUserId: ai.id }, { ai: ai.shown, member: keeper?.name ?? '', pausedByOther: Boolean(keeper && keeper.id !== me && keeper.pausedByKeeper) }, (on) => (busy = on));
		if (mine.isCurrent()) busy = false;
		if (!said) return;
		await load();
		await say(said.text, said.error);
	}

	async function disconnect(ai: Ai): Promise<void> {
		if (busy) return;
		if (ai.kind === 'member') return decide(ai, 'retire');
		const mine = work(), t = (key: string) => $_(`ai_list.${key}`, { values: { ai: ai.shown } });
		note = null;
		const agreed = await confirmAction({ title: t('disconnect_title'), body: `${t(ai.kind === 'key' || ai.kind === 'address' ? `disconnect_${ai.kind}` : 'disconnect_body')} ${t(ai.kind === 'key' || ai.kind === 'address' ? 'disconnect_back_bot' : 'disconnect_back')}`, confirm: t('disconnect'), cancel: $_('common.cancel'), danger: true });
		if (!agreed || !mine.isCurrent()) return;
		busy = true;
		await ensureFreshAccessToken(mine.origin).catch(() => undefined);
		const answer = await disconnectAi({ server: mine.origin, token: getAuthToken(mine.origin) ?? '' }, ai.id);
		if (!mine.isCurrent()) return;
		await load();
		busy = false;
		if (answer.outcome === 'done') await say(t('disconnected'));
		else await say(answer.outcome === 'unsure' ? $_('member_ai.unsure') : $_(answer.reason ? 'member_ai.refused' : 'member_ai.failed', { values: { reason: answer.reason ?? '' } }), true);
	}

	function whose(ai: Ai): string {
		if (ai.kind === 'project') return $_('ai_list.in_project', { values: { project: ai.project?.name ?? '?' } });
		if (ai.kind !== 'member') return $_(`ai_list.${ai.kind}`);
		if (ai.keeper && ai.keeper.id === me) return $_(ai.computer ? 'ai_list.your_computer' : 'ai_list.yours');
		return ai.keeper ? $_(ai.computer ? 'ai_list.computer_of' : 'ai_list.of_member', { values: { name: ai.keeper.name ?? $_('member_ai.gone', { values: { id: ai.keeper.id } }) } }) : $_('ai_list.member');
	}
	/** Where its apps are, when none of them uses the address the owner is at. */
	function otherAddress(ai: Ai): string {
		if (isCurrentTailcatProxy()) return '';
		const made = ai.connections.map((connection) => madeElsewhere(connection.url, $activeServerUrl));
		return made.every(Boolean) ? made[0]?.at ?? '' : '';
	}
	const readOnly = (ai: Ai) => (ai.readOnlyRooms === 0 ? '' : ai.readOnlyRooms === ai.rooms ? $_('ai_list.read_all') : $_('ai_list.read_some', { values: { count: ai.readOnlyRooms } }));
	/** The owner lifts only their own pause, so the row says whose it is. */
	const pausedBy = ({ keeper }: Ai) => (!keeper || keeper.id === me || !keeper.pausedByKeeper ? 'paused_you' : keeper.pausedByOwner ? 'paused_both' : 'paused_member');
	const people = (ai: Ai) => [...new Set(ai.people.map((person) => person.name ?? '?'))].join(', ');
	const apps = (ai: Ai) => [...new Set(ai.people.map((person) => person.app).filter(Boolean))].join(', ');
	const PICKS = [['ai', 'bots.connect_ai'], ['bot', 'bots.make'], ['address', 'bots.address']] as const;
	const DOT = { on: 'ok', waiting: 'off', paused: 'warn', stopped: 'danger' } as const;
</script>

<svelte:window onfocus={() => { if (list) void hear(); }} />

<section class="sc-panel ai-table" aria-labelledby="{uid}-title" aria-busy={busy}>
	<div class="head">
		<h2 id="{uid}-title">{$_('ai_list.title')}</h2>
		{#if list?.view === 'ready'}<button type="button" class="w-btn" aria-expanded={adding} disabled={busy} onclick={() => void add()}><Icon name="plus" size={16} />{$_('ai_list.add')}</button>{/if}
	</div>
	<div class="news" tabindex="-1" bind:this={news}>{#if note}<p class:problem={note.error} role={note.error ? 'alert' : 'status'}>{note.text}</p>{/if}</div>

	{#if !isOwner}
		<p>{$_('ai_list.owner_only')}</p>
	{:else if !list}
		<p role="status">{$_('ai_list.loading')}</p>
	{:else if list.view !== 'ready'}
		<p class:problem={list.view === 'error'} role={list.view === 'error' ? 'alert' : 'note'}>{$_(`ai_list.${list.view}`)}</p>
		{#if list.view === 'error'}<div><button type="button" class="w-btn" onclick={() => void load()}>{$_('bot_rooms.load_again')}</button></div>{/if}
	{:else}
		{#if adding && !pick}
			<div class="picks" role="group" aria-label={$_('ai_list.add')}>
				{#each PICKS as [what, label] (what)}<button type="button" onclick={() => (pick = what)}><b>{$_(label)}</b><small>{$_(`bots.about_${what}`)}</small></button>{/each}
			</div>
		{/if}
		{#if adding && pick === 'ai'}<AiConnectForm {ais} {deps} {work} onmade={(now) => void made(now)} oncancel={() => { adding = false; pick = null; }} />
		{:else if adding && (pick === 'bot' || pick === 'address')}<MakeBotForm kind={pick} {ais} {deps} {work} onmade={(now) => void made(now)} oncancel={() => { adding = false; pick = null; }} />{/if}
		{#if !ais.length}
			{#if !adding}<p>{$_('ai_list.none')}</p>{/if}
		{:else}
			<ul>
				{#each ais as ai (ai.id)}
					{@const state = aiState(ai)}
					{@const open = openId === ai.id}
					{@const at = otherAddress(ai)}
					<li>
						<div class="row" class:quiet={state !== 'on'}>
							<div class="name"><strong><i class="w-dot w-dot--{DOT[state]}" aria-hidden="true"></i><bdi>{ai.shown}</bdi></strong><small>{whose(ai)}{#if at}{' · '}{$_('ai_list.at', { values: { address: at } })}{/if}</small></div>
							<div>
								{#if ai.kind === 'address'}<span>{#if ai.posts}<bdi>#{ai.posts.name}</bdi>{:else}{$_('ai_list.count', { values: { count: 0 } })}{/if}</span>
								{:else}<span>{$_('ai_list.count', { values: { count: ai.rooms } })}</span>{#if readOnly(ai)}<small>{readOnly(ai)}</small>{/if}{/if}
							</div>
							<div>
								{#if state === 'waiting'}<span>{$_('ai_list.waiting')}</span>
								{:else if state === 'paused'}<span>{$_(`ai_list.${pausedBy(ai)}`)}</span>
								{:else if state === 'stopped'}<span>{$_('ai_list.stopped')}</span>
								{:else if ai.people.length}<span><bdi>{people(ai)}</bdi></span>{#if apps(ai)}<small>{apps(ai)}</small>{/if}
								{:else if ai.kind !== 'address'}<span>{$_('ai_list.own_key')}</span>{/if}
							</div>
							<div>{#if ai.lastUsedAt !== null}<span>{$_('ai_list.used', { values: { ago: ago(ai.lastUsedAt, now, $currentLocale || undefined) } })}</span>{:else if state !== 'waiting'}<span>{$_('ai_list.unused')}</span>{/if}</div>
							<div class="ends">
								<button type="button" class="w-ibtn" id="{uid}-{ai.id}" aria-expanded={open} aria-label={$_('ai_list.settings_of', { values: { ai: ai.shown } })} title={$_('ai_list.settings')} disabled={busy} onclick={() => void toggle(ai)}><Icon name="more" /></button>
								<button type="button" class="w-ibtn" aria-label={$_(ai.kind === 'member' ? 'member_ai.retire_name' : 'ai_list.disconnect_of', { values: { ai: ai.shown } })} title={$_(ai.kind === 'member' ? 'member_ai.retire' : 'ai_list.disconnect')} disabled={busy} onclick={() => void disconnect(ai)}><Icon name="minus" /></button>
							</div>
						</div>
						{#if open}
							<AiSettings {ai} {deps} {work} fresh={fresh?.id === ai.id ? fresh : null} onfresh={(now) => (fresh = { id: ai.id, missed: [], humanLeftOut: false, ...now })} onlook={() => void hear()} onchanged={() => load()} onpause={(pause) => void decide(ai, pause ? 'pause' : 'resume')} bind:unsaved />
						{/if}
					</li>
				{/each}
			</ul>
		{/if}
	{/if}
</section>

<style>
	.head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
	.picks { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 15rem), 1fr)); gap: 8px; }
	.picks button { display: grid; align-content: start; gap: 4px; padding: 14px 16px; border: var(--w-bw) solid var(--w-line-strong); border-radius: var(--radius-md); background: var(--w-lift); color: var(--w-text); text-align: start; cursor: pointer; }
	.picks button:hover { background: var(--w-raise); }
	.picks button:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
	.picks b { font: var(--w-t-label); }
	p, small { margin: 0; color: var(--w-mute); font: var(--w-t-small); overflow-wrap: anywhere; }
	.problem { color: var(--w-danger); }
	.news { outline: none; }
	.news:not(:has(p)) { display: none; }
	ul { display: grid; margin: 0; padding: 0; list-style: none; }
	li { min-width: 0; border-top: var(--w-bw) solid var(--w-line); }
	li:first-child { border-top: 0; }
	.row { display: grid; grid-template-columns: minmax(0, 1.5fr) minmax(0, 0.8fr) minmax(0, 1.1fr) minmax(0, 1.1fr) auto; gap: 2px 18px; align-items: center; padding: 11px 0; }
	.row > div { display: grid; gap: 1px; min-width: 0; }
	.row span { min-width: 0; overflow-wrap: anywhere; color: var(--w-text); font: var(--w-t-small); }
	.quiet span { color: var(--w-mute); }
	strong { display: flex; align-items: baseline; gap: 9px; min-width: 0; color: var(--w-text); font: var(--w-t-label); overflow-wrap: anywhere; }
	.name small { padding-inline-start: 17px; }
	.w-dot { flex: none; transform: translateY(-1px); }
	.row > .ends { display: flex; justify-content: flex-end; gap: 2px; }
	.ends [aria-expanded='true'] { background: var(--w-raise); color: var(--w-text); }
	@media (max-width: 860px) {
		.row { display: flex; flex-wrap: wrap; gap: 0 14px; padding: 12px 0; }
		.row > .name { order: -2; flex: 1 1 calc(100% - 110px); }
		.row > .ends { order: -1; }
		.row > div:not(.name, .ends) { display: flex; flex-wrap: wrap; gap: 0 5px; }
		.row > .name + div { padding-inline-start: 17px; }
	}
	@media (max-width: 640px) { .ends > button { width: 44px; height: 44px; } }
</style>
