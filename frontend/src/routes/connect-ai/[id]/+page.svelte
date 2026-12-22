<script lang="ts">
	import { _ } from '$lib/i18n';
	import { onMount } from 'svelte';
	import { page } from '$app/stores';
	import { getAuthToken } from '$lib/authSession';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import { keepDeviceProof, signInRequest } from '$lib/deviceProof';
	import { passwordWaitText } from '$lib/passwordWait';
	import { aiAppName } from '$lib/aiConnections';
	import { initializeTheme } from '$lib/theme/initTheme';
	import '../../../styles/components/desktop-hosting.css';

	type Review = { project: string | null; wholeServer?: boolean; rooms?: string[] | null; botName?: string; app: string; place: string; returnAddress: string; account: string; refuseUrl: string };
	let step: 'loading' | 'sign-in' | 'review' | 'done' | 'stopped' = $state('loading');
	let review: Review | null = $state(null);
	let username = $state(''), password = $state(''), error = $state(''), busy = $state(false);
	const name = $derived(aiAppName(review?.app ?? ''));
	// This page belongs to the server that opened it, whatever server the app last used.
	let server = '';
	// Signing in here is for this one Allow. Kept off the browser's storage, it cannot change
	// or mix with the account the app itself is using.
	let signedInHere: string | null = null;
	let request: Record<string, string> = {};

	async function call(action: 'review' | 'allow') {
		if (!signedInHere) await ensureFreshAccessToken(server);
		const token = signedInHere ?? getAuthToken(server);
		if (!token) return null;
		const response = await fetch(`${server}/api/ai-connections/${encodeURIComponent($page.params.id ?? '')}/${action}`, {
			method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(request)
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
			const answer = await call('allow');
			if (!answer) { step = 'sign-in'; return; }
			step = 'done'; location.assign(answer.returnUrl);
		} catch (cause) { failed(cause); }
		finally { busy = false; }
	}
</script>

<svelte:head><title>{$_('connect_ai.title')}</title><meta name="referrer" content="no-referrer" /><meta name="robots" content="noindex" /></svelte:head>
<main class="desktop-communities connect-ai">
	{#if step === 'loading'}<p role="status">{$_('connect_ai.loading')}</p>
	{:else if step === 'sign-in'}
		<h1>{$_('connect_ai.sign_in_first')}</h1>
		<form onsubmit={(event) => { event.preventDefault(); void signIn(); }}>
			<label for="ai-name">{$_('join_page.username')}</label><input id="ai-name" bind:value={username} required autocomplete="username" autocapitalize="none" />
			<label for="ai-password">{$_('login.auth.password_placeholder')}</label><input id="ai-password" type="password" bind:value={password} required autocomplete="current-password" />
			<div class="actions"><button disabled={busy}>{$_('connect_ai.sign_in')}</button></div>
		</form>
	{:else if step === 'review' && review}
		{#if review.wholeServer}
			<h1>{$_('connect_ai.server_heading', { values: { app: name, server: location.host } })}</h1>
			<p>{$_('connect_ai.server_can', { values: { app: name } })}</p>
			{#if review.rooms?.length}
				<p>{$_('connect_ai.server_rooms')}</p>
				<ul class="rooms">{#each review.rooms as room}<li>#{room}</li>{/each}</ul>
			{:else}<p>{$_('connect_ai.server_no_rooms')}</p>{/if}
			<p>{$_('connect_ai.server_never')}</p>
			<p>{$_('connect_ai.server_seen', { values: { name: `@${review.botName}` } })}</p>
		{:else}
			<h1>{$_('connect_ai.heading', { values: { app: name, project: review.project ?? '' } })}</h1>
			<p>{$_('connect_ai.can', { values: { app: name } })}</p>
		{/if}
		<p class="notice warning"><strong>{review.place === 'this_computer' ? $_('connect_ai.only_here') : $_('connect_ai.only_site', { values: { site: review.place } })}</strong></p>
		<div class="row actions"><button disabled={busy} onclick={allow}>{$_('connect_ai.allow')}</button><button class="secondary" disabled={busy} onclick={() => { step = 'done'; location.assign(review!.refuseUrl); }}>{$_('connect_ai.refuse')}</button></div>
		<p class="small">{$_('connect_ai.signed_in_as', { values: { name: review.account } })} <button class="link" onclick={() => { review = null; step = 'sign-in'; }}>{$_('connect_ai.not_you')}</button></p>
		<p class="small muted">{$_('connect_ai.returns_to')} <code>{review.returnAddress}</code></p>
	{:else if step === 'done'}<p role="status">{$_('connect_ai.back')}</p>
	{:else}<h1>{$_('connect_ai.stopped')}</h1>{/if}
	{#if error}<p class="notice error" role="alert">{error}</p>{/if}
</main>

<style>
	.connect-ai { max-width: 560px; }
	.connect-ai .actions + p { margin-top: var(--space-5); }
	.connect-ai h1, .connect-ai .rooms { overflow-wrap: anywhere; }
	.connect-ai .rooms { display: flex; flex-wrap: wrap; gap: var(--space-1) var(--space-4); max-height: 11rem; overflow-y: auto; margin: 0 0 var(--space-4); padding: 0; list-style: none; color: var(--text-heading); font-weight: 600; }
	.connect-ai button.link { min-height: 0; padding: 0; border: 0; background: none; color: var(--accent-secondary); font-weight: 400; text-decoration: underline; }
</style>
