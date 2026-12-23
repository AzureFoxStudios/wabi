<script lang="ts">
	import { _ } from '$lib/i18n';
	import { onMount } from 'svelte';
	import { getAuthToken, onAuthSessionCleared } from '$lib/authSession';
	import { getServerUrl } from '$lib/serverUrl';
	import { requestStepupToken } from '$lib/api/stepup';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import { isCurrentTailcatProxy } from '$lib/tailcatConnection';
	import { AI_APPS, aiAppName, createAiConnection, reachableFromTheWeb, setupLine, type AiApp, type AiConnection } from '$lib/aiConnections';

	import Icon from './ui/Icon.svelte';
	import Notice from './ui/Notice.svelte';
	import EmptyState from './ui/EmptyState.svelte';

	/** `standalone`: a page of its own, so it also says why there is nothing to connect. */
	let { channelId, onConnected = () => {}, standalone = false }: { channelId: string; onConnected?: () => void; standalone?: boolean } = $props();
	let missing: 'unsupported' | 'failed' | null = $state(null);
	let connections: AiConnection[] = $state([]);
	let canManage = $state(false), loaded = $state(false), project = $state('');
	let app: AiApp = $state('codex');
	let password = $state(''), busy = $state(false), error = $state(''), copied = $state(false), confirming = $state(false);
	let epoch = 0;

	const connection = $derived(connections.find((entry) => entry.app === app) ?? null);
	const name = $derived(aiAppName(app));
	const line = $derived(connection ? setupLine(app, project, connection.url) : '');
	const invite = $derived(connection ? `${$_(`pai.invite_${app}`, { values: { project } })}\n\n${line}\n\n${$_('pai.invite_allow')}` : '');

	function reset() { epoch++; connections = []; canManage = false; loaded = false; missing = null; password = ''; error = ''; copied = false; confirming = false; busy = false; }
	function choose(next: AiApp) { app = next; password = ''; error = ''; copied = false; confirming = false; }

	async function load() {
		const ticket = ++epoch, origin = getServerUrl();
		try {
			const response = await fetch(`${origin}/api/ai-connections/project/${encodeURIComponent(channelId)}`, { headers: { Authorization: `Bearer ${getAuthToken()}` } });
			const data = await response.json().catch(() => null);
			if (ticket !== epoch) return;
			// Guests and older servers have nothing to show here.
			if (!response.ok || !Array.isArray(data?.connections)) { missing = response.ok || response.status === 404 ? 'unsupported' : 'failed'; return; }
			connections = data.connections; canManage = data.canManage; project = data.project; loaded = true; missing = null;
		} catch { if (ticket === epoch) missing = 'failed'; }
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
<section class="ai-connection" class:standalone aria-labelledby="ai-connection-title">
	<h3 id="ai-connection-title">{$_('pai.title')}</h3>
	<div class="w-seg apps" role="group" aria-label={$_('pai.which')}>
		{#each AI_APPS as entry (entry.id)}<button type="button" aria-pressed={app === entry.id} disabled={busy} onclick={() => choose(entry.id)}>{entry.name}</button>{/each}
		<!-- Hermes, Claude Code and anything else that can add an MCP server by its address. -->
		<button type="button" aria-pressed={app === 'other'} disabled={busy} onclick={() => choose('other')}>{$_('pai.other')}</button>
	</div>
	{#if connection}
		{#if (app === 'claude' || app === 'chatgpt') && !reachableFromTheWeb(connection.url)}<div class="warn" role="note"><Icon name="info" size={16} /><span>{$_('pai.private_address', { values: { app: name } })}</span></div>{/if}
		<pre>{invite}</pre>
		<div class="row"><button type="button" class="w-btn w-btn--primary" onclick={copy}><Icon name={copied ? 'check' : 'copy'} size={16} />{copied ? $_('pai.copied') : $_('pai.copy')}</button><span>{$_('pai.safe')}</span></div>
		{#if connection.people?.length}
			<p class="people">{$_('pai.connected')} {connection.people.map((person) => person.name).filter((person, at, all) => all.indexOf(person) === at).join(', ')}</p>
		{/if}
		{#if canManage}<div class="row"><button type="button" class="w-btn w-btn--danger w-btn--sm" disabled={busy} onclick={remove}>{confirming ? $_('pai.remove_sure', { values: { app: name } }) : $_('pai.remove')}</button>{#if confirming}<button type="button" class="w-btn w-btn--quiet w-btn--sm" disabled={busy} onclick={() => (confirming = false)}>{$_('pai.keep')}</button>{/if}</div>{/if}
	{:else if canManage}
		<p>{$_('pai.what', { values: { app: name } })}</p>
		<form onsubmit={(event) => { event.preventDefault(); void create(); }}>
			<label><span class="w-label">{$_('pai.password')}</span><input class="w-field" type="password" bind:value={password} autocomplete="current-password" disabled={busy} /></label>
			<button type="submit" class="w-btn w-btn--primary w-btn--lg" disabled={busy || !password}>{busy ? $_('tail.connecting') : $_('pai.create')}</button>
		</form>
	{:else}<p>{$_('pai.ask_owner', { values: { app: name } })}</p>{/if}
	{#if error}<Notice title={error} />{/if}
</section>
{:else if standalone && missing === 'unsupported'}
	<EmptyState icon="box" as="h3" title={$_('pai.unsupported_title')} text={$_('pai.unsupported_text')} />
{:else if standalone && missing === 'failed'}
	<Notice title={$_('pai.err_load')} onretry={() => void load()} retryLabel={$_('common.retry')} />
{/if}

<style>
	.ai-connection { display: grid; justify-items: start; gap: 12px; padding: 16px 0 20px; border-bottom: var(--w-bw) solid var(--w-line); color: var(--w-text); }
	.ai-connection.standalone { max-width: 44rem; padding: 0; border: 0; }
	h3 { margin: 0; font: var(--w-t-heading); }
	p { max-width: 64ch; margin: 0; color: var(--w-mute); font: var(--w-t-ui); }
	.apps { flex-wrap: wrap; }
	.row { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
	.row span { color: var(--w-mute); font: var(--w-t-small); }
	form { display: flex; flex-wrap: wrap; align-items: end; gap: 8px; width: 100%; }
	label { flex: 1 1 14rem; max-width: 22rem; }
	pre { box-sizing: border-box; width: 100%; margin: 0; padding: 14px 16px; border-inline-start: 2px solid var(--w-line-strong); background: var(--w-sink); font: var(--w-t-ui); overflow-wrap: anywhere; white-space: pre-wrap; user-select: all; }
	.warn { display: flex; gap: 10px; max-width: 64ch; color: var(--w-mute); font: var(--w-t-small); }
	.warn > :global(svg) { flex: none; margin-top: 2px; color: var(--w-warn); }
</style>
