<script lang="ts">
	import { _ } from '$lib/i18n';
	import { onDestroy, onMount, untrack } from 'svelte';
	import BaseModal from '../BaseModal.svelte';
	import { adminResetUserPassword } from '$lib/api';
	import { getAuthToken, authSessionGeneration, onAuthSessionCleared } from '$lib/authSession';
	import { activeServerUrl } from '$lib/serverUrl';
	import { currentUser, type User } from '$lib/socket';
	import { createAdminPasswordReset, type PasswordResetState } from '$lib/adminPasswordReset';

	let { user, canManageTargetUser, onClose }: {
		user: User;
		canManageTargetUser: (user: User) => boolean;
		onClose: () => void;
	} = $props();
	let password = $state('');
	let confirmation = $state('');
	// The acting admin's own password, spent on a step-up proof for this one request.
	let actorPassword = $state('');
	let stepupPassword = '';
	let resetState = $state<PasswordResetState>({ pending: false, error: '', complete: false });
	const originServer = $activeServerUrl;
	const originActor = $currentUser?.dbUserId;
	// The dialog owns the target captured when opened, never a later row selection.
	const targetUserId = untrack(() => user.dbUserId ?? 0);
	const request = createAdminPasswordReset(targetUserId, {
		context: () => ({ server: $activeServerUrl, actorId: $currentUser?.dbUserId ?? null, generation: authSessionGeneration($activeServerUrl), token: getAuthToken($activeServerUrl), allowed: canManageTargetUser(user) }),
		reset: (token, target, newPassword, temporary) => adminResetUserPassword(token, target, newPassword, temporary, stepupPassword),
		changed: (next) => { resetState = next; }
	});
	$effect(() => {
		if ($currentUser?.dbUserId !== originActor || !canManageTargetUser(user) || $activeServerUrl !== originServer) onClose();
	});
	onMount(() => onAuthSessionCleared((server) => {
		if (server !== originServer) return;
		request.dispose();
		password = '';
		confirmation = '';
		actorPassword = '';
		onClose();
	}));
	onDestroy(() => { request.dispose(); password = ''; confirmation = ''; actorPassword = ''; });
	function close() { if (!resetState.pending) onClose(); }
	async function submit(event: SubmitEvent) {
		event.preventDefault();
		stepupPassword = actorPassword;
		const outcome = request.submit(password, confirmation);
		stepupPassword = '';
		// The own password is spent on this one step-up. The new password stays
		// only until the reset succeeds, so a refused attempt need not be retyped.
		if (resetState.pending) actorPassword = '';
		if (await outcome) { password = ''; confirmation = ''; }
	}
</script>

<BaseModal isOpen={true} onClose={close} showCloseButton={false} title={$_('apr.title', { values: { name: user.username } })} width="480px">
	<form class="password-reset-form" onsubmit={submit}>
		{#if resetState.complete}
			<p role="status" class="password-reset-success">{$_('apr.success', { values: { name: user.username } })}</p>
			<p>{$_('apr.share')}</p>
			<div class="password-reset-actions"><button type="button" class="reset-primary" onclick={close}>{$_('login.wizard.step_done')}</button></div>
		{:else}
			<p>{$_('apr.replaces')}</p>
			<p data-note="recorded">{$_('apr.recorded')}</p>
			<label>{$_('profile_settings.new_password')}<input type="password" name="admin-new-password" autocomplete="new-password" bind:value={password} disabled={resetState.pending} required minlength="8" /></label>
			<label>{$_('login.auth.confirm_password_placeholder')}<input type="password" name="admin-confirm-password" autocomplete="new-password" bind:value={confirmation} disabled={resetState.pending} required minlength="8" /></label>
			<p class="password-reset-hint">{$_('apr.hint')}</p>
			<label>{$_('apr.your_password')}<input type="password" name="admin-own-password" autocomplete="current-password" bind:value={actorPassword} disabled={resetState.pending} required /></label>
			{#if resetState.error}<p role="alert" class="password-reset-error">{resetState.error}</p>{/if}
			{#if resetState.pending}<p role="status">{$_('apr.resetting_status')}</p>{/if}
			<div class="password-reset-actions">
				<button type="button" onclick={close} disabled={resetState.pending}>{$_('common.cancel')}</button>
				<button type="submit" class="reset-primary" disabled={resetState.pending}>{resetState.pending ? $_('apr.resetting') : $_('apr.reset')}</button>
			</div>
		{/if}
	</form>
</BaseModal>

<style>
	.password-reset-form { display: grid; gap: 1rem; padding: 0.75rem 1.5rem 1.5rem; }
	.password-reset-form p { margin: 0; color: var(--w-mute); line-height: 1.6; overflow-wrap: anywhere; }
	.password-reset-form label { display: grid; gap: 0.5rem; color: var(--w-text); font-size: 0.9rem; }
	.password-reset-form input { box-sizing: border-box; width: 100%; min-width: 0; min-height: 44px; padding: 0.65rem 0.75rem; border: 1px solid var(--w-line-strong); border-radius: calc(10px * var(--w-rs, 1)); background: var(--w-sink); color: var(--w-text); font: inherit; }
	.password-reset-hint { font-size: 0.8rem; }
	.password-reset-form .password-reset-error { color: var(--w-danger); }
	.password-reset-form .password-reset-success { color: var(--color-success); }
	.password-reset-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 0.75rem; margin-top: 0.25rem; }
	.password-reset-actions button { min-height: 44px; padding: 0.65rem 1rem; border: 1px solid var(--w-line-strong); border-radius: calc(10px * var(--w-rs, 1)); background: var(--w-raise); color: var(--w-text); font: inherit; font-weight: 600; cursor: pointer; }
	.password-reset-actions .reset-primary { background: var(--w-accent); color: var(--w-on-accent); border-color: var(--w-accent); }
	.password-reset-actions button:not(:disabled):hover { background: var(--w-raise); }
	.password-reset-actions .reset-primary:not(:disabled):hover { background: var(--w-accent); }
	.password-reset-actions button:disabled { opacity: 0.6; cursor: wait; }
	.password-reset-form :is(input, button):focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
</style>
