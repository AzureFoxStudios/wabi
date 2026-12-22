<script lang="ts">
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { activeServerUrl } from '$lib/serverUrl';
	import { getAuthToken } from '$lib/authSession';
	let active = $state(false);
	let until: string | null = $state(null);
	let loading = $state(true);
	let busy = $state(false);
	let error = $state('');
	async function request(init: RequestInit = {}) {
		const token = getAuthToken($activeServerUrl);
		if (!token) throw new Error('Sign in again to manage join controls.');
		const response = await fetch(`${$activeServerUrl}/api/server-center/raid-mode`, {
			...init, credentials: 'include', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) }
		});
		const data = await response.json().catch(() => ({}));
		if (!response.ok) throw new Error(data.error || `Join control request failed (${response.status}).`);
		return data;
	}
	async function refresh() {
		loading = true; error = '';
		try { const data = await request(); active = data.active; until = data.until; }
		catch (cause) { error = cause instanceof Error ? cause.message : 'Could not load join controls.'; }
		finally { loading = false; }
	}
	async function setMinutes(minutes: number) {
		busy = true; error = '';
		try { const data = await request({ method: 'PUT', body: JSON.stringify({ minutes }) }); active = data.active; until = data.until; }
		catch (cause) { error = cause instanceof Error ? cause.message : 'Could not update join controls.'; }
		finally { busy = false; }
	}
	onMount(() => { void refresh(); });
</script>

<section class="sc-panel join-controls">
	<div><h2>Temporary join controls</h2><p>{$_('ast.raid_desc')}</p><strong>{loading ? 'Loading…' : active && until ? `Active until ${new Date(until).toLocaleString()}` : 'Normal joining'}</strong></div>
	<div class="buttons"><button onclick={() => setMinutes(30)} disabled={busy || loading}>30 min</button><button onclick={() => setMinutes(60)} disabled={busy || loading}>1 hour</button><button onclick={() => setMinutes(240)} disabled={busy || loading}>4 hours</button>{#if active}<button onclick={() => setMinutes(0)} disabled={busy || loading}>Turn off</button>{/if}</div>
	{#if error}<p class="error" role="alert">{error}</p>{/if}
</section>

<style>
	.join-controls p {
		max-width: 68ch;
		margin: 4px 0 12px;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.join-controls strong {
		font: var(--w-t-label);
	}
	.buttons {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
	.buttons button {
		min-height: 32px;
		padding: 0 12px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-md);
		background: transparent;
		color: var(--w-text);
		font: var(--w-t-label-sm);
		cursor: pointer;
	}
	.buttons button:hover:not(:disabled) {
		background: var(--w-raise);
	}
	.buttons button:disabled {
		opacity: 0.5;
	}
	.join-controls .error {
		color: var(--w-danger);
	}
	@media (pointer: coarse) {
		.buttons button {
			min-height: 44px;
		}
	}
</style>
