<script lang="ts">
	import { _ } from '$lib/i18n';
	import { onMount } from 'svelte';
	import { getAuthToken, onAuthSessionCleared } from '$lib/authSession';
	import { getServerUrl } from '$lib/serverUrl';
	import { requestStepupToken } from '$lib/api/stepup';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import { isCurrentTailcatProxy } from '$lib/tailcatConnection';
	import { AI_APPS, aiAppName, createAiConnection, reachableFromTheWeb, setupLine, type AiApp, type AiConnection } from '$lib/aiConnections';

	let { channelId, onConnected = () => {} }: { channelId: string; onConnected?: () => void } = $props();
	let connections: AiConnection[] = $state([]);
	let canManage = $state(false), loaded = $state(false), project = $state('');
	let app: AiApp = $state('codex');
	let password = $state(''), busy = $state(false), error = $state(''), copied = $state(false), confirming = $state(false);
	let epoch = 0;

	const connection = $derived(connections.find((entry) => entry.app === app) ?? null);
	const name = $derived(aiAppName(app));
	const line = $derived(connection ? setupLine(app, project, connection.url) : '');
	const invite = $derived(connection ? `${$_(`pai.invite_${app}`, { values: { project } })}\n\n${line}\n\n${$_('pai.invite_allow')}` : '');

	function reset() { epoch++; connections = []; canManage = false; loaded = false; password = ''; error = ''; copied = false; confirming = false; busy = false; }
	function choose(next: AiApp) { app = next; password = ''; error = ''; copied = false; confirming = false; }

	async function load() {
		const ticket = ++epoch, origin = getServerUrl();
		try {
			const response = await fetch(`${origin}/api/ai-connections/project/${encodeURIComponent(channelId)}`, { headers: { Authorization: `Bearer ${getAuthToken()}` } });
			const data = await response.json().catch(() => null);
			if (ticket !== epoch) return;
			// Guests and older servers have nothing to show here.
			if (!response.ok || !Array.isArray(data?.connections)) return;
			connections = data.connections; canManage = data.canManage; project = data.project; loaded = true;
		} catch { /* The Project view already reports a lost connection. */ }
	}
	$effect(() => { void channelId; reset(); void load(); });
	onMount(() => onAuthSessionCleared(reset));

	async function create() {
		if (busy || !password) return;
		// Over the desktop app's private tunnel the address is this computer's own; no invite could use it.
		if (isCurrentTailcatProxy()) { password = ''; error = $_('pai.err_tunnel'); return; }
		const spent = password, ticket = epoch; password = ''; busy = true; error = '';
		try {
			await createAiConnection(
				{ origin: getServerUrl(), channelId, app, password: spent },
				{ refresh: (server) => ensureFreshAccessToken(server), token: (server) => getAuthToken(server), stepup: requestStepupToken, fetch: (url, init) => fetch(url, init) },
				{ password: $_('pai.err_password'), signIn: $_('pai.err_signin'), setup: $_('pai.err_setup') }
			);
			if (ticket !== epoch) return;
			await load(); onConnected();
		} catch (cause) { if (ticket === epoch) error = cause instanceof Error ? cause.message : $_('pai.err_setup'); }
		finally { busy = false; }
	}
	async function copy() {
		try { await navigator.clipboard.writeText(invite); copied = true; error = ''; }
		catch { error = $_('pai.err_copy'); }
	}
	async function remove() {
		if (busy || !connection) return;
		if (!confirming) { confirming = true; return; }
		busy = true; error = '';
		try {
			const response = await fetch(`${getServerUrl()}/api/ai-connections/${connection.id}/remove`, { method: 'POST', headers: { Authorization: `Bearer ${getAuthToken()}` } });
			if (!response.ok) throw new Error();
			confirming = false; copied = false; await load(); onConnected();
		} catch { error = $_('pai.err_remove'); }
		finally { busy = false; }
	}
</script>

{#if loaded}
<section class="ai-connection" aria-labelledby="ai-connection-title">
	<h3 id="ai-connection-title">{$_('pai.title')}</h3>
	<div class="apps" role="group" aria-label={$_('pai.which')}>
		{#each AI_APPS as entry (entry.id)}<button type="button" aria-pressed={app === entry.id} disabled={busy} onclick={() => choose(entry.id)}>{entry.name}</button>{/each}
		<!-- Hermes, Claude Code and anything else that can add an MCP server by its address. -->
		<button type="button" aria-pressed={app === 'other'} disabled={busy} onclick={() => choose('other')}>{$_('pai.other')}</button>
	</div>
	{#if connection}
		{#if (app === 'claude' || app === 'chatgpt') && !reachableFromTheWeb(connection.url)}<p role="note">{$_('pai.private_address', { values: { app: name } })}</p>{/if}
		<pre>{invite}</pre>
		<div class="row"><button type="button" class="primary" onclick={copy}>{copied ? $_('pai.copied') : $_('pai.copy')}</button><span>{$_('pai.safe')}</span></div>
		{#if connection.people?.length}
			<p class="people">{$_('pai.connected')} {connection.people.map((person) => person.name).filter((person, at, all) => all.indexOf(person) === at).join(', ')}</p>
		{/if}
		{#if canManage}<div class="row"><button type="button" disabled={busy} onclick={remove}>{confirming ? $_('pai.remove_sure', { values: { app: name } }) : $_('pai.remove')}</button>{#if confirming}<button type="button" disabled={busy} onclick={() => (confirming = false)}>{$_('pai.keep')}</button>{/if}</div>{/if}
	{:else if canManage}
		<p>{$_('pai.what', { values: { app: name } })}</p>
		<form onsubmit={(event) => { event.preventDefault(); void create(); }}>
			<label>{$_('pai.password')}<input type="password" bind:value={password} autocomplete="current-password" disabled={busy} /></label>
			<button type="submit" class="primary" disabled={busy || !password}>{busy ? $_('tail.connecting') : $_('pai.create')}</button>
		</form>
	{:else}<p>{$_('pai.ask_owner', { values: { app: name } })}</p>{/if}
	{#if error}<p class="error" role="alert">{error}</p>{/if}
</section>
{/if}

<style>
	.ai-connection { margin: 1rem 0 0; padding: 1rem; border: 1px solid var(--w-line); border-radius: calc(14px * var(--w-rs, 1)); background: var(--w-raise); color: var(--w-text); font-size: .85rem; }
	h3 { margin: 0 0 .75rem; font-size: 1rem; }
	p { margin: .75rem 0; line-height: 1.55; color: var(--w-mute); }
	.apps, .row, form { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
	form { align-items: end; }
	.row { margin-top: .75rem; }
	.row span { color: var(--w-mute); font-size: .78rem; }
	button, input { font: inherit; color: var(--w-text); background: var(--w-bg2); border: 1px solid var(--w-line-strong); border-radius: calc(10px * var(--w-rs, 1)); padding: .55rem .8rem; min-height: 40px; box-sizing: border-box; }
	button { cursor: pointer; }
	button:disabled { opacity: .5; cursor: default; }
	button[aria-pressed='true'], .primary { border-color: var(--w-accent); }
	.primary { font-weight: 600; }
	label { display: grid; gap: .35rem; flex: 1 1 14rem; max-width: 22rem; }
	pre { margin: .9rem 0 0; padding: .9rem; white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; line-height: 1.55; background: var(--w-bg2); border-radius: calc(10px * var(--w-rs, 1)); user-select: all; }
	.people { margin-bottom: 0; }
	.error { color: var(--color-danger); }
</style>
