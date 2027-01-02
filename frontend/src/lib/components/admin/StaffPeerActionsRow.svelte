<script lang="ts">
	/**
	 * Admin › Roles: the owner's "Admins can act on other admins" switch (`staff_peer_actions`).
	 * Only the owner changes it: turning it on spends a password step-up (the server refuses one
	 * older than two minutes), turning it off needs none. Other admins see it read-only.
	 */
	import { onDestroy, onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { currentUser, users, serverMembers } from '$lib/socket';
	import { activeServerUrl } from '$lib/serverUrl';
	import { getAuthToken } from '$lib/authSession';
	import { getApiBase } from '$lib/api/utils';
	import { saveAdminPolicy } from '$lib/api/admin';
	import { requestStepupToken } from '$lib/api/stepup';
	import { passwordWaitOf } from '$lib/passwordWait';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import { staffPeerActions } from '$lib/staffPeerActions';
	import Switch from '../ui/Switch.svelte';

	const isOwner = $derived($currentUser?.highestRole === 'owner');
	const isStaff = $derived(isOwner || $currentUser?.highestRole === 'admin');
	/** The owner chose "on" and is asked for their password before anything is saved. */
	let confirming = $state(false);
	let password = $state('');
	let saving = $state(false);
	let note = $state<{ text: string; error: boolean } | null>(null);
	let warning = $state<HTMLElement | null>(null);
	/** Re-mounts the Switch after a cancel or a save, so it always shows the server's value. */
	let switchKey = $state(0);

	const shownOn = $derived(confirming || $staffPeerActions.adminsOnAdmins);
	const canToggle = $derived(isOwner && $staffPeerActions.state === 'ready' && !saving);
	const changedByName = $derived.by(() => {
		const id = $staffPeerActions.changedBy;
		if (id == null) return '';
		const known = [$currentUser, ...$users, ...$serverMembers].find((user) => user?.dbUserId === id);
		return known?.username || String(id);
	});
	const changedAtText = $derived.by(() => {
		const at = $staffPeerActions.changedAt;
		if (!at) return '';
		const date = new Date(at);
		return Number.isNaN(date.getTime()) ? at : date.toLocaleString();
	});

	onMount(() => { void staffPeerActions.refresh(); });
	onDestroy(() => { password = ''; });

	function cancelConfirm(): void {
		confirming = false;
		password = '';
		switchKey += 1;
	}

	function onToggle(on: boolean): void {
		if (!canToggle) return;
		note = null;
		if (on) {
			confirming = true;
			// Not the password field: on a phone that would scroll the warning away before anybody has read it.
			queueMicrotask(() => warning?.focus());
			return;
		}
		if (confirming) {
			cancelConfirm();
			return;
		}
		void save(false, '');
	}

	async function confirmOn(event: SubmitEvent): Promise<void> {
		event.preventDefault();
		const spent = password;
		// The password is spent on this one step-up and never kept.
		password = '';
		if (!spent) return;
		await save(true, spent);
	}

	async function save(on: boolean, ownPassword: string): Promise<void> {
		if (!isOwner || saving) return;
		const server = $activeServerUrl;
		saving = true;
		note = null;
		try {
			await ensureFreshAccessToken(server);
			const bearer = getAuthToken(server);
			if (!bearer) throw new Error('signed out');
			const stepupToken = on ? await requestStepupToken(getApiBase(), bearer, ownPassword) : undefined;
			await saveAdminPolicy(bearer, 'staff_peer_actions', { adminsOnAdmins: on }, stepupToken);
			if (server !== $activeServerUrl) return;
			confirming = false;
			note = { text: $_('rnp.peer_saved'), error: false };
		} catch (error) {
			console.warn('[Admin] staff_peer_actions save failed:', error);
			if (server !== $activeServerUrl) return;
			// Nothing changed. Only a refused password, or the wait after too many, keeps the form open for a retry, with the
			// switch still showing the pending "on"; any other failure closes it, so the Switch
			// re-mounted below shows the server's value. Never the server's raw error text.
			const e = error as { status?: unknown; stage?: unknown } | null;
			const wait = passwordWaitOf(error);
			if (on && e?.stage === 'stepup' && e?.status === 401) {
				note = { text: $_('rnp.peer_wrong_password'), error: true };
			} else if (on && wait) {
				note = { text: wait, error: true };
			} else {
				confirming = false;
				password = '';
				note = { text: $_(typeof e?.status === 'number' ? 'rnp.peer_refused' : 'rnp.peer_error'), error: true };
			}
		} finally {
			saving = false;
			if (server === $activeServerUrl) {
				await staffPeerActions.refresh();
				switchKey += 1;
			}
		}
	}
</script>

{#if isStaff}
	<div class="peer-row" aria-busy={$staffPeerActions.state === 'loading' || saving}>
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label" id="staff-peer-actions-label">{$_('rnp.peer_label')}</p>
				<p class="w-srow__hint" id="staff-peer-actions-hint">{$_(isOwner ? 'rnp.peer_short' : 'rnp.peer_short_admin')}</p>
			</div>
			<div class="w-srow__control">
				{#key switchKey}
					<Switch
						labelledby="staff-peer-actions-label"
						describedby="staff-peer-actions-hint"
						checked={shownOn}
						disabled={!canToggle}
						onchange={onToggle}
					/>
				{/key}
			</div>
		</div>
		<details>
			<summary>{$_('owner_setup.more')}</summary>
			<p>{$_(isOwner ? 'rnp.peer_hint' : 'rnp.peer_hint_admin')}</p>
			<p>{$_(isOwner ? 'rnp.peer_warning' : 'rnp.peer_warning_admin')}</p>
		</details>
		{#if !isOwner}<p class="peer-note">{$_('rnp.peer_owner_only')}</p>{/if}
		{#if $staffPeerActions.state === 'loading'}
			<p class="peer-note" role="status">{$_('rnp.peer_loading')}</p>
		{:else if $staffPeerActions.state === 'error'}
			<p class="peer-note is-error" role="alert">
				{$_('rnp.peer_load_failed')}
				<button type="button" onclick={() => void staffPeerActions.refresh()}>{$_('rnp.peer_retry')}</button>
			</p>
		{:else if changedByName || changedAtText}
			<p class="peer-note">{$_('rnp.peer_changed', { values: { name: changedByName || '?', date: changedAtText || '?' } })}</p>
		{/if}
		{#if confirming && isOwner}
			<form class="peer-confirm" onsubmit={confirmOn}>
				<!-- Folded away above, but never for whoever is about to turn it on. -->
				<p class="peer-warning" id="staff-peer-actions-warning" tabindex="-1" bind:this={warning}>{$_('rnp.peer_warning')}</p>
				<label>{$_('rnp.peer_password')}<input type="password" name="staff-peer-actions-password" autocomplete="current-password" aria-describedby="staff-peer-actions-warning" bind:value={password} disabled={saving} required /></label>
				<div class="peer-actions">
					<button type="button" onclick={cancelConfirm} disabled={saving}>{$_('common.cancel')}</button>
					<button type="submit" class="peer-primary" disabled={saving || !password}>{$_('rnp.peer_confirm')}</button>
				</div>
			</form>
		{/if}
		{#if saving}
			<p class="peer-note" role="status">{$_('rnp.peer_saving')}</p>
		{:else if note}
			<p class="peer-note" class:is-error={note.error} role={note.error ? 'alert' : 'status'}>{note.text}</p>
		{/if}
	</div>
{/if}

<style>
	.peer-row { display: grid; gap: 8px; padding: 12px 0; border-top: var(--w-bw) solid var(--w-line); }
	.peer-row > .w-srow { padding-bottom: 0; border-bottom: 0; }
	.peer-warning, .peer-note, details p { margin: 0; color: var(--w-mute); font: 400 calc(13px * var(--w-fs, 1))/1.5 var(--w-sans); }
	.peer-warning { color: var(--w-text); outline: none; }
	details p { margin-top: 8px; }
	summary { width: fit-content; }
	summary:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
	.peer-note.is-error { color: var(--w-danger); }
	.peer-confirm { display: grid; gap: 8px; }
	.peer-confirm label { display: grid; gap: 5px; font: 600 calc(12px * var(--w-fs, 1)) var(--w-sans); color: var(--w-mute); }
	.peer-confirm input { min-width: 0; min-height: 36px; padding: 7px 10px; border: var(--w-bw, 1px) solid var(--w-line-strong); border-radius: calc(10px * var(--w-rs, 1)); background: var(--w-sink); color: var(--w-text); font: 400 calc(14px * var(--w-fs, 1)) var(--w-sans); }
	.peer-confirm input:focus { outline: none; border-color: var(--w-accent); box-shadow: var(--w-ring); }
	.peer-actions { display: flex; flex-wrap: wrap; gap: 10px; }
	button { min-height: 34px; padding: 6px 13px; border: var(--w-bw, 1px) solid var(--w-line-strong); border-radius: calc(10px * var(--w-rs, 1)); background: transparent; color: var(--w-text); font: 600 calc(13px * var(--w-fs, 1)) var(--w-sans); cursor: pointer; }
	button:hover:not(:disabled) { background: var(--w-raise); border-color: var(--w-accent); }
	button:disabled { opacity: 0.45; cursor: not-allowed; }
	.peer-primary { background: var(--w-accent); color: var(--w-on-accent); border-color: var(--w-accent); }
	.peer-primary:hover:not(:disabled) { background: var(--w-accent); }
	:is(input, button):focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
</style>
