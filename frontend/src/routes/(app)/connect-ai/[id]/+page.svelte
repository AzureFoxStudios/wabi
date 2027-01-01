<script lang="ts">
	import { _ } from '$lib/i18n';
	import { onMount } from 'svelte';
	import { page } from '$app/stores';
	import { getAuthToken } from '$lib/authSession';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import { keepDeviceProof, signInRequest } from '$lib/deviceProof';
	import { passwordWaitText } from '$lib/passwordWait';
	import { requestStepupToken } from '$lib/api/stepup';
	import { aiAppName } from '$lib/aiConnections';
	import { initializeTheme } from '$lib/theme/initTheme';
	import '../../../../styles/components/desktop-hosting.css';

	type Review = { project: string | null; wholeServer?: boolean; ownAi?: boolean; openToOthers?: boolean; rooms?: string[] | null; botName?: string; app: string; place: string; returnAddress: string; account: string; refuseUrl: string };
	let step: 'loading' | 'sign-in' | 'review' | 'done' | 'stopped' = $state('loading');
	let review: Review | null = $state(null);
	let username = $state(''), password = $state(''), error = $state(''), ownPassword = $state(''), busy = $state(false);
	const name = $derived(aiAppName(review?.app ?? ''));
	// This page belongs to the server that opened it, whatever server the app last used.
	let server = $state('');
	// Signing in here is for this one Allow. Kept off the browser's storage, it cannot change
	// or mix with the account the app itself is using.
	let signedInHere: string | null = null;
	let request: Record<string, string> = {};

	/** Allowing one's own AI (`ownAi`) needs the password again; the server refuses it otherwise. */
	async function call(action: 'review' | 'allow', withPassword?: string) {
		if (!signedInHere) await ensureFreshAccessToken(server);
		const token = signedInHere ?? getAuthToken(server);
		if (!token) return null;
		const proof: Record<string, string> = withPassword ? { 'X-Stepup-Token': await requestStepupToken(server, token, withPassword) } : {};
		const response = await fetch(`${server}/api/ai-connections/${encodeURIComponent($page.params.id ?? '')}/${action}`, {
			method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...proof }, body: JSON.stringify(request)
		});
		if (response.status === 401) { signedInHere = null; return null; }
		const data = await response.json().catch(() => null);
		if (!response.ok) throw Object.assign(new Error(data?.error ?? $_('connect_ai.failed')), { status: response.status });
		return data;
	}
	function failed(cause: unknown) {
		error = cause instanceof Error ? cause.message : $_('connect_ai.failed');
		// A guest, or a member of another Project, may have a second account.
		step = (cause as { status?: number })?.status === 403 ? 'sign-in' : 'stopped';
	}
	async function start() {
		try { review = await call('review'); step = review ? 'review' : 'sign-in'; }
		catch (cause) { failed(cause); }
	}
	onMount(() => {
		void initializeTheme(false);
		// Another page could show this one inside itself and trick someone into pressing Allow.
		if (window.top !== window) { step = 'stopped'; error = $_('connect_ai.framed'); return; }
		server = location.origin;
		request = Object.fromEntries(new URLSearchParams(location.search));
		void start();
	});
	async function signIn() {
		if (busy || !username || !password) return;
		busy = true; error = '';
		try {
			const response = await signInRequest(server, (proof) => fetch(`${server}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...proof }, body: JSON.stringify({ username, password }) }));
			const data = await response.json().catch(() => null);
			if (!response.ok) throw new Error(passwordWaitText(response.status, data) ?? data?.error ?? $_('connect_ai.failed'));
			keepDeviceProof(data, server);
			password = '';
			signedInHere = data.accessToken;
			await start();
		} catch (cause) { error = cause instanceof Error ? cause.message : $_('connect_ai.failed'); }
		finally { busy = false; }
	}
	async function allow() {
		if (busy) return;
		busy = true; error = '';
		try {
			const answer = await call('allow', review?.ownAi ? ownPassword : undefined);
			if (!answer) { step = 'sign-in'; return; }
			step = 'done'; location.assign(answer.returnUrl);
		} catch (cause) {
			// A wrong password, or too many: the page stays, to try again.
			const refused = cause as { stage?: string; status?: number; passwordWait?: boolean };
			if (refused?.stage !== 'stepup') return failed(cause);
			error = refused.status === 401 ? $_('connect_ai.own_wrong_password') : refused.passwordWait ? (cause as Error).message : $_('connect_ai.failed');
		} finally { ownPassword = ''; busy = false; }
	}
</script>

<svelte:head><title>{$_('connect_ai.title')}</title><meta name="referrer" content="no-referrer" /><meta name="robots" content="noindex" /></svelte:head>
<main class="desktop-communities connect-ai">
	{#if step === 'loading'}<p role="status">{$_('connect_ai.loading')}</p>
	{:else if step === 'sign-in'}
		<h1>{$_('connect_ai.sign_in_first')}</h1>
		<form onsubmit={(event) => { event.preventDefault(); void signIn(); }}>
			<label class="w-label" for="ai-name">{$_('join_page.username')}</label><input class="w-field" id="ai-name" bind:value={username} required autocomplete="username" autocapitalize="none" />
			<label class="w-label" for="ai-password">{$_('login.auth.password_placeholder')}</label><input class="w-field" id="ai-password" type="password" bind:value={password} required autocomplete="current-password" />
			<div class="actions"><button class="w-btn w-btn--primary" disabled={busy}>{$_('connect_ai.sign_in')}</button></div>
		</form>
	{:else if step === 'review' && review}
		{#if review.ownAi}
			<h1>{$_('connect_ai.own_heading', { values: { app: name, name: `@${review.botName}` } })}</h1>
			<p>{$_('connect_ai.own_can', { values: { app: name } })}</p>
			{#if review.rooms?.length}
				<p>{$_('connect_ai.server_rooms')}</p>
				<ul class="rooms">{#each review.rooms as room}<li>#{room}</li>{/each}</ul>
			{:else}<p>{$_('connect_ai.own_no_rooms')}</p>{/if}
			<p>{$_('connect_ai.server_never')}</p>
			<p>{$_('connect_ai.server_alerts')}</p>
			<p>{$_('connect_ai.own_seen', { values: { name: `@${review.botName}` } })}</p>
			<p>{$_(review.openToOthers ? 'connect_ai.own_calls_open' : 'connect_ai.own_calls')}</p>
		{:else if review.wholeServer}
			<h1>{$_('connect_ai.server_heading', { values: { app: name, server: location.host } })}</h1>
			<p>{$_('connect_ai.server_can', { values: { app: name } })}</p>
			<p>{$_('connect_ai.server_shared', { values: { name: `@${review.botName}` } })}</p>
			{#if review.rooms?.length}
				<p>{$_('connect_ai.server_rooms')}</p>
				<ul class="rooms">{#each review.rooms as room}<li>#{room}</li>{/each}</ul>
			{:else}<p>{$_('connect_ai.server_no_rooms')}</p>{/if}
			<p>{$_('connect_ai.server_never')}</p>
			<p>{$_('connect_ai.server_alerts')}</p>
			<p>{$_('connect_ai.server_seen', { values: { name: `@${review.botName}` } })}</p>
		{:else}
			<h1>{$_('connect_ai.heading', { values: { app: name, project: review.project ?? '' } })}</h1>
			<p>{$_('connect_ai.can', { values: { app: name } })}</p>
		{/if}
		<p class="w-notice w-notice--warn"><strong class="w-notice__text">{review.place === 'this_computer' ? $_('connect_ai.only_here') : $_('connect_ai.only_site', { values: { site: review.place } })}</strong></p>
		<form onsubmit={(event) => { event.preventDefault(); void allow(); }}>
			{#if review.ownAi}<label class="w-label" for="own-password">{$_('connect_ai.own_password')}</label><input class="w-field" id="own-password" type="password" bind:value={ownPassword} required autocomplete="current-password" />{/if}
			<div class="row actions"><button class="w-btn w-btn--primary" disabled={busy}>{$_('connect_ai.allow')}</button><button type="button" class="w-btn" disabled={busy} onclick={() => { step = 'done'; location.assign(review!.refuseUrl); }}>{$_('connect_ai.refuse')}</button></div>
		</form>
		<p class="small">{$_('connect_ai.signed_in_as', { values: { name: review.account } })} <button class="link" onclick={() => { review = null; ownPassword = ''; step = 'sign-in'; }}>{$_('connect_ai.not_you')}</button></p>
		<p class="small muted">{$_('connect_ai.returns_to')} <code>{review.returnAddress}</code></p>
	{:else if step === 'done'}<p role="status">{$_('connect_ai.back')}</p>
	{:else}
		<h1>{$_('connect_ai.stopped')}</h1>
		<!-- Somebody's own AI is not there for their other account. -->
		{#if server}<p class="small"><button class="link" onclick={() => { error = ''; step = 'sign-in'; }}>{$_('connect_ai.not_you')}</button></p>{/if}
	{/if}
	{#if error}<div class="w-notice" role="alert"><p class="w-notice__text">{error}</p></div>{/if}
</main>

<style>
	.connect-ai { max-width: 560px; }
	.connect-ai form + p { margin-top: var(--space-5); }
	.connect-ai h1, .connect-ai .rooms { overflow-wrap: anywhere; }
	.connect-ai .rooms { display: flex; flex-wrap: wrap; gap: var(--space-1) var(--space-4); max-height: 11rem; overflow-y: auto; margin: 0 0 var(--space-4); padding: 0; list-style: none; color: var(--text-heading); font-weight: 600; }
	.connect-ai .w-notice { margin-block: 16px; }
	@media (pointer: coarse) { .connect-ai .w-btn, .connect-ai .w-field { min-height: 44px; } }
	.connect-ai button.link { min-height: 0; padding: 0; border: 0; background: none; color: var(--accent-secondary); font-weight: 400; text-decoration: underline; }
</style>
