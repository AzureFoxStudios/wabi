<script lang="ts">
	/**
	 * Settings › My AI: a registered member asks for an AI account of their own and runs it. What
	 * the server's answers mean is decided in myAi.ts; what is allowed is decided by the server
	 * alone. One approved AI is one MyAiCard. Settings lists this page for registered members only.
	 */
	import { onDestroy, onMount, tick, untrack } from 'svelte';
	import { _, currentLocale } from '$lib/i18n';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import { authSessionGeneration, getAuthToken, onAuthSessionCleared } from '$lib/authSession';
	import { AI_APPS, aiAppName, type AiApp } from '$lib/aiConnections';
	import { askMyAi, groupMyAis, loadMyAis, readConnection, suggestedAiName, type MyAi, type MyAiAnswer, type MyAisView } from '$lib/myAi';
	import { myAiProblem } from '$lib/myAiProblem';
	import { activeServerUrl, normalizeServerUrl } from '$lib/serverUrl';
	import { currentUser } from '$lib/socket';
	import { isCurrentTailcatProxy } from '$lib/tailcatConnection';
	import AiLimitsPanel from '../admin/AiLimitsPanel.svelte';
	import Icon from '../ui/Icon.svelte';
	import Segmented from '../ui/Segmented.svelte';
	import MyAiCard from './MyAiCard.svelte';
	import MyAiLog from './MyAiLog.svelte';

	const uid = $props.id();
	let list = $state.raw<MyAisView | null>(null);
	let reading = $state(false);
	let sending = $state(false);
	const APPS: AiApp[] = [...AI_APPS.map((entry) => entry.id), 'other'];
	let app = $state<AiApp>('claude');
	/** null: the suggested name. What the member types stays. */
	let typed = $state<string | null>(null);
	let purpose = $state('');
	let note = $state<{ text: string; error: boolean } | null>(null);
	let news = $state<HTMLElement | null>(null);
	let epoch = 0;

	const me = $derived($currentUser?.dbUserId ?? null);
	/** Changes only with the server or the account, not with every profile update. */
	const realm = $derived(JSON.stringify([$activeServerUrl, me]));
	const groups = $derived(list?.view === 'ready' ? groupMyAis(list.ais) : null);
	const name = $derived(typed ?? suggestedAiName($currentUser?.username ?? '', app, list?.view === 'ready' ? list.ais.map((ai) => ai.username) : []));
	/** The server lets the owner go without asking themselves. */
	const mayConnectComputer = $derived(Boolean(groups?.kept.length) || $currentUser?.highestRole === 'owner');
	const date = (micros: number) => new Date(micros / 1000).toLocaleDateString($currentLocale || undefined, { dateStyle: 'medium' });

	/**
	 * The server and account this work belongs to, taken before anything is awaited. `send` answers
	 * null once either has changed, and then sends nothing more.
	 */
	function scope() {
		const server = $activeServerUrl, before = realm, generation = authSessionGeneration(server);
		const here = () => before === realm && generation === authSessionGeneration(server);
		async function place() {
			await ensureFreshAccessToken(server).catch(() => undefined);
			const token = getAuthToken(server);
			return here() ? { server, token } : null;
		}
		async function send(path: string, body?: object, proof?: string): Promise<MyAiAnswer | null> {
			const at = await place();
			if (!at) return null;
			const answer: MyAiAnswer = at.token ? await askMyAi({ server, token: at.token }, path, body, proof) : { kind: 'signed_out' };
			return here() ? answer : null;
		}
		return { server, here, place, send };
	}

	async function load(): Promise<void> {
		const ticket = ++epoch, work = scope();
		reading = true;
		const at = await work.place();
		const found: MyAisView | null = !at ? null : at.token ? await loadMyAis({ server: at.server, token: at.token }) : { view: 'signed_out' };
		if (ticket !== epoch || !found || !work.here()) return;
		list = found;
		reading = false;
	}
	function clear(): void { epoch += 1; list = null; reading = false; sending = false; note = null; typed = null; purpose = ''; }
	$effect(() => { realm; untrack(() => { clear(); void load(); }); });
	onMount(() => onAuthSessionCleared((server) => {
		// Another saved server is none of this page's business.
		if (normalizeServerUrl(server) !== normalizeServerUrl($activeServerUrl)) return;
		clear();
		list = { view: 'signed_out' };
	}));
	onDestroy(clear);

	/** The button keeps the focus, and the answer is also said when nothing changed. */
	async function checkAgain(): Promise<void> {
		if (reading || sending) return;
		note = null;
		await load();
		if (list?.view === 'ready') note = { text: $_('my_ai.checked'), error: false };
	}

	async function ask(event: SubmitEvent): Promise<void> {
		event.preventDefault();
		if (sending || !name.trim()) return;
		const work = scope(), wanted = name.trim();
		sending = true;
		note = null;
		const answer = await work.send('request', { username: wanted, note: purpose.trim() });
		if (!answer) return;
		if (answer.kind === 'ok') { typed = null; purpose = ''; }
		await load();
		if (!work.here()) return;
		sending = false;
		note = answer.kind === 'ok' ? { text: $_('my_ai.asked', { values: { ai: wanted } }), error: false } : { text: myAiProblem($_, answer), error: true };
		await tick();
		// The form may be gone: keep the focus where the news is.
		if (answer.kind === 'ok') news?.focus();
	}

	/** Makes the computer's account and its address; its own card then shows what to do. */
	async function connectComputer(): Promise<void> {
		if (sending) return;
		// Over the desktop app's private tunnel the address is this computer's own; no program could use it.
		if (isCurrentTailcatProxy()) { note = { text: $_('pai.err_tunnel'), error: true }; return; }
		const work = scope();
		sending = true;
		note = null;
		const answer = await work.send('computer', { origin: new URL(work.server || location.origin, location.origin).origin });
		if (!answer) return;
		await load();
		if (!work.here()) return;
		sending = false;
		const made = answer.kind === 'ok' && readConnection(answer.data);
		note = made ? { text: $_('my_ai.computer_ready'), error: false } : { text: myAiProblem($_, answer.kind === 'ok' ? { kind: 'unsure' } : answer), error: true };
		await tick();
		news?.focus();
	}

	/** The section goes away with the request, so the focus moves to the news. */
	async function takeBack(open: MyAi): Promise<void> {
		if (sending) return;
		const work = scope();
		sending = true;
		note = null;
		const answer = await work.send('withdraw', { requestId: open.requestId });
		if (!answer) return;
		await load();
		if (!work.here()) return;
		sending = false;
		note = answer.kind === 'ok' ? { text: $_('my_ai.taken_back', { values: { ai: open.username } }), error: false } : { text: myAiProblem($_, answer), error: true };
		await tick();
		news?.focus();
	}
</script>

{#snippet facts()}
	<section class="settings-block" aria-labelledby="{uid}-know">
		<h3 class="settings-block__title" id="{uid}-know">{$_('my_ai.know')}</h3>
		<ul class="know" aria-labelledby="{uid}-know">
			{#each ['know_cost', 'know_read', 'know_name', 'know_reach'] as key (key)}<li>{$_(`my_ai.${key}`)}</li>{/each}
		</ul>
	</section>
{/snippet}

<div class="my-ai" aria-busy={reading || sending}>
	{#if list && !groups?.kept.length}
		<p class="settings-block__hint intro">{$_('my_ai.intro')}</p>
		{@render facts()}
	{/if}

	<!-- The button and what came of it stand together, at the top of a page that can be long. -->
	<div class="check">
		{#if list && list.view !== 'old' && list.view !== 'refused'}
			<button type="button" class="w-btn w-btn--quiet w-btn--sm" aria-disabled={reading || sending} onclick={() => void checkAgain()}><Icon name="refresh" size={14} />{$_('my_ai.check')}</button>
		{/if}
		<div class="news" tabindex="-1" bind:this={news}>
			{#if note}<p class:is-error={note.error} role={note.error ? 'alert' : 'status'}>{note.text}</p>{/if}
		</div>
	</div>

	{#if !list}
		<p role="status">{$_('my_ai.loading')}</p>
	{:else if list.view !== 'ready'}
		<p class:is-error={list.view !== 'old'} role={list.view === 'old' ? 'note' : 'alert'}>{$_(`my_ai.view_${list.view}`)}</p>
	{:else if groups}
		{#each groups.kept as ai (ai.requestId)}
			<MyAiCard {ai} {me} allPaused={list.allPaused} aisMayTalk={list.aisMayTalk} startOpen={groups.kept.length === 1} {scope} reload={load} />
		{/each}

		{#if groups.kept.length || groups.computer || mayConnectComputer}
			<section class="settings-block" aria-labelledby="{uid}-computer">
				<h3 class="settings-block__title" id="{uid}-computer">{$_('my_ai.computer_title')}</h3>
				<p class="settings-block__hint">{$_('my_ai.computer_hint')}</p>
				{#if !groups.computer}
					<div class="act"><button type="button" class="w-btn" class:w-btn--primary={groups.kept.length > 0} aria-disabled={sending} onclick={() => void connectComputer()}>{$_('my_ai.computer_connect')}</button></div>
				{/if}
			</section>
		{/if}
		{#if groups.computer}
			<MyAiCard ai={groups.computer} {me} allPaused={list.allPaused} aisMayTalk={list.aisMayTalk} startOpen={true} {scope} reload={load} />
			<AiLimitsPanel />
		{/if}

		{#if groups.open}
			{@const open = groups.open}
			<section class="settings-block" aria-labelledby="{uid}-open">
				<h3 class="settings-block__title" id="{uid}-open">{$_('my_ai.waiting')}</h3>
				<p class="settings-block__hint">{$_('my_ai.waiting_text', { values: { ai: open.username, date: date(open.createdAt) } })}</p>
				{#if open.note}<p class="settings-block__hint said"><bdi>{open.note}</bdi></p>{/if}
				<div class="act"><button type="button" class="w-btn" aria-disabled={sending} onclick={() => void takeBack(open)}>{$_('my_ai.take_back')}</button></div>
			</section>
		{:else}
			{#if groups.denied}
				<section class="settings-block" aria-labelledby="{uid}-denied">
					<h3 class="settings-block__title" id="{uid}-denied">{$_('my_ai.denied')}</h3>
					<p class="settings-block__hint">{$_(groups.denied.reason ? 'my_ai.denied_because' : 'my_ai.denied_text', { values: { ai: groups.denied.username } })}</p>
					{#if groups.denied.reason}<p class="settings-block__hint said"><bdi>{groups.denied.reason}</bdi></p>{/if}
				</section>
			{/if}
			<section class="settings-block" aria-labelledby="{uid}-ask">
				<h3 class="settings-block__title" id="{uid}-ask">{$_(groups.kept.length ? 'my_ai.ask_more' : 'my_ai.ask_title')}</h3>
				<p class="settings-block__hint">{$_('my_ai.ask_hint')}</p>
				<form onsubmit={ask}>
					<div class="which">
						<p id="{uid}-which" class="w-label">{$_('my_ai.app_pick')}</p>
						<Segmented mode="pressed" labelledby="{uid}-which" options={APPS.map((entry) => ({ value: entry, label: entry === 'other' ? $_('my_ai.app_other') : aiAppName(entry) }))} bind:value={app} />
					</div>
					<div>
						<label class="w-label" for="{uid}-name">{$_('my_ai.name')}</label>
						<input class="w-field" id="{uid}-name" value={name} oninput={(event) => (typed = event.currentTarget.value)} required maxlength="64" autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="{uid}-name-hint" />
						<p id="{uid}-name-hint">{$_('my_ai.name_hint')}</p>
					</div>
					<div>
						<label class="w-label" for="{uid}-note">{$_('my_ai.note')}</label>
						<textarea class="w-field" id="{uid}-note" bind:value={purpose} rows="3" maxlength="280" aria-describedby="{uid}-note-hint"></textarea>
						<p id="{uid}-note-hint">{$_('my_ai.note_hint')}</p>
					</div>
					<button type="submit" class="w-btn w-btn--primary" aria-disabled={sending || !name.trim()}>{$_(sending ? 'my_ai.working' : 'my_ai.ask')}</button>
				</form>
			</section>
		{/if}

		{#if groups.over.length}
			<details>
				<summary class="w-disclosure"><Icon name="chevRight" size={16} />{$_('my_ai.over', { values: { count: groups.over.length } })}</summary>
				<ul class="over">
					{#each groups.over as ai (ai.requestId)}
						<li>
							<strong><bdi>{ai.username}</bdi></strong>
							<p>{$_(`my_ai.over_${ai.status}`)} · {date(ai.createdAt)}</p>
							{#if ai.reason}<p class="said"><bdi>{ai.reason}</bdi></p>{/if}
							{#if ai.botUserId !== null}<MyAiLog botUserId={ai.botUserId} {me} {scope} />{/if}
						</li>
					{/each}
				</ul>
			</details>
		{/if}
		{#if groups.kept.length}{@render facts()}{/if}
	{/if}
</div>

<style>
	.my-ai { display: grid; gap: 24px; min-width: 0; color: var(--w-text); font: var(--w-t-ui); }
	.my-ai > * { min-width: 0; }
	p { color: var(--w-mute); font: var(--w-t-small); overflow-wrap: anywhere; }
	p:not(:global(.settings-block__hint)), p.intro { margin: 0; }
	/* Four facts side by side, each under its own rule. */
	.know { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 280px), 1fr)); gap: 0 32px; margin: 12px 0 0; padding: 0; list-style: none; }
	.know li { padding: 12px 0; border-top: var(--w-bw) solid var(--w-line); color: var(--w-mute); font: var(--w-t-small); text-wrap: pretty; overflow-wrap: anywhere; }
	.my-ai .said { margin-top: 8px; }
	.said { white-space: pre-line; padding-inline-start: 12px; border-inline-start: 2px solid var(--w-line-strong); }
	.check { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; }
	.check:not(:has(button, p)) { display: none; }
	/* The quiet button's words line up with the text under it. */
	.check > button { margin-inline-start: -10px; }
	.news { flex: 1 1 12rem; min-width: 0; outline: none; }
	.my-ai .is-error { color: var(--w-danger); }
	.act { margin-top: 16px; }
	form { display: grid; gap: 16px; max-width: 30rem; margin-top: 16px; }
	.my-ai form p { margin-top: 6px; }
	form .w-field { width: 100%; box-sizing: border-box; }
	form > button { justify-self: start; }
	.my-ai form .w-label { margin: 0 0 6px; }
	summary { list-style: none; }
	.over { display: grid; margin: 0; padding: 0; list-style: none; }
	.over li { display: grid; gap: 4px; min-width: 0; padding: 12px 0; border-top: var(--w-bw) solid var(--w-line); }
	.over strong { font: var(--w-t-label); overflow-wrap: anywhere; }
	@media (max-width: 640px) {
		form > button { justify-self: stretch; }
		.which > :global(.w-seg) { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
		.which > :global(.w-seg > button) { height: 44px; }
	}
</style>
