<script lang="ts">
	/**
	 * Admin › Infrastructure: the owner's "Admins can add call helper machines" switch
	 * (`call_helper_machines`). Only the owner changes it; admins see it read-only. The warning
	 * about what such a machine can tell is always shown.
	 */
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { currentUser, users, serverMembers } from '$lib/socket';
	import { activeServerUrl } from '$lib/serverUrl';
	import { getAuthToken } from '$lib/authSession';
	import { saveAdminPolicy } from '$lib/api/admin';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import { callHelperPolicy, callHelperRowView } from '$lib/callHelperPolicy';
	import Switch from '../ui/Switch.svelte';

	let { owner = false }: { owner?: boolean } = $props();
	let saving = $state(false);
	let note = $state<{ text: string; error: boolean } | null>(null);
	/** Re-mounts the Switch after a save, so it always shows the server's value. */
	let switchKey = $state(0);

	const view = $derived(callHelperRowView({ owner, state: $callHelperPolicy.state, adminsMayAdd: $callHelperPolicy.adminsMayAdd, saving }));
	const changedByName = $derived.by(() => {
		const id = $callHelperPolicy.changedBy;
		if (id == null) return '';
		return [$currentUser, ...$users, ...$serverMembers].find((user) => user?.dbUserId === id)?.username || `#${id}`;
	});
	const changedAtText = $derived.by(() => {
		const date = new Date($callHelperPolicy.changedAt ?? NaN);
		return Number.isNaN(date.getTime()) ? '' : date.toLocaleString();
	});

	onMount(() => { void callHelperPolicy.refresh(); });

	async function save(adminsMayAdd: boolean): Promise<void> {
		if (view.disabled) return;
		const server = $activeServerUrl;
		saving = true;
		note = null;
		try {
			await ensureFreshAccessToken(server);
			const bearer = getAuthToken(server);
			if (!bearer) throw new Error('signed out');
			await saveAdminPolicy(bearer, 'call_helper_machines', { adminsMayAdd });
			if (server === $activeServerUrl) note = { text: $_('infra.call_helper_saved'), error: false };
		} catch (error) {
			console.warn('[Admin] call_helper_machines save failed:', error);
			if (server !== $activeServerUrl) return;
			// A server error can come after a part was already done; only a 4xx is a plain no.
			const status = (error as { status?: unknown } | null)?.status;
			const refused = typeof status === 'number' && status < 500;
			note = { text: $_(refused ? 'infra.call_helper_refused' : 'infra.call_helper_error'), error: true };
		} finally {
			if (server === $activeServerUrl) await callHelperPolicy.refresh();
			saving = false;
			switchKey += 1;
		}
	}
</script>

<div class="call-helper" aria-busy={$callHelperPolicy.state === 'loading' || saving}>
	<div class="w-srow">
		<div class="w-srow__text">
			<p class="w-srow__label" id="call-helper-label">{$_('infra.call_helper_label')}</p>
			<p class="w-srow__hint" id="call-helper-hint">{$_(view.hintKey)}</p>
		</div>
		<div class="w-srow__control">
			{#key switchKey}
				<Switch
					labelledby="call-helper-label"
					describedby="call-helper-hint call-helper-warning"
					checked={view.checked}
					disabled={view.disabled}
					onchange={(on: boolean) => void save(on)}
				/>
			{/key}
		</div>
	</div>
	<p class="warning" id="call-helper-warning">{$_('infra.call_helper_warning')}</p>
	<p>{$_('infra.call_helper_how')}</p>
	{#if view.showOwnerOnlyNote}<p>{$_('infra.call_helper_owner_only')}</p>{/if}
	{#if $callHelperPolicy.state === 'loading'}
		<p role="status">{$_('infra.call_helper_loading')}</p>
	{:else if view.showLoadError}
		<p class="is-error" role="alert">
			{$_('infra.call_helper_load_failed')}
			<button type="button" onclick={() => void callHelperPolicy.refresh()}>{$_('infra.call_helper_retry')}</button>
		</p>
	{:else if changedByName || changedAtText}
		<p>{$_('infra.call_helper_changed', { values: { name: changedByName || '?', date: changedAtText || '?' } })}</p>
	{/if}
	{#if saving}
		<p role="status">{$_('infra.call_helper_saving')}</p>
	{:else if note}
		<p class:is-error={note.error} role={note.error ? 'alert' : 'status'}>{note.text}</p>
	{/if}
</div>

<style>
	.call-helper { display: grid; gap: 8px; padding: 12px; margin-bottom: var(--space-3); border: var(--w-bw, 1px) solid var(--w-line); border-radius: calc(10px * var(--w-rs, 1)); background: var(--w-bg); }
	.call-helper > p { margin: 0; color: var(--w-mute); font: 400 calc(13px * var(--w-fs, 1))/1.5 var(--w-sans); }
	.call-helper > .warning { color: var(--w-text); }
	.call-helper > .is-error { color: var(--w-danger); }
	button { min-height: 34px; padding: 6px 13px; border: var(--w-bw, 1px) solid var(--w-line-strong); border-radius: calc(10px * var(--w-rs, 1)); background: transparent; color: var(--w-text); font: 600 calc(13px * var(--w-fs, 1)) var(--w-sans); cursor: pointer; }
	button:hover { background: var(--w-raise); border-color: var(--w-accent); }
	button:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
</style>
