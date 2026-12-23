<script lang="ts">
	/**
	 * The sign-in page, for the owner of the server who lost the password: one recovery code and a new
	 * password. It is the same for everybody who opens it and never says who the owner is or whether
	 * codes exist; only a right code is answered with the name to sign in with.
	 */
	import { onMount, tick } from 'svelte';
	import { _ } from '$lib/i18n';
	import { useRecoveryCode } from '$lib/recoveryCodes';
	import Icon from '$lib/components/ui/Icon.svelte';

	let { server, address, ondone, onback }: { server: string; /** The server as people read it. */ address: string; ondone: (username: string, password: string) => void; onback: () => void } = $props();

	const uid = $props.id();
	let code = $state('');
	let password = $state('');
	let again = $state('');
	let busy = $state(false);
	let problem = $state('');
	let heading = $state<HTMLElement | null>(null);
	let field = $state<HTMLInputElement | null>(null);

	onMount(() => { heading?.focus(); return () => { code = password = again = ''; }; });

	async function submit(event: SubmitEvent): Promise<void> {
		event.preventDefault();
		if (busy) return;
		problem = '';
		if (password.length < 8) { problem = 'login.errors.password_min'; return; }
		if (new TextEncoder().encode(password).length > 72) { problem = 'owner_recovery.password_long'; return; }
		if (password !== again) { problem = 'login.errors.password_mismatch'; return; }
		busy = true;
		const answer = await useRecoveryCode(server, code, password);
		busy = false;
		if (answer.outcome === 'done') return ondone(answer.username, password);
		problem = `owner_recovery.err_${answer.outcome}`;
		await tick();
		field?.focus();
	}
</script>

<header class="login-auth-heading">
	<h2 tabindex="-1" bind:this={heading} class="recovery-heading">{$_('owner_recovery.title')}</h2>
	<p>{$_('owner_recovery.what')}</p>
	<p class="second">{$_('owner_recovery.none')}</p>
	{#if address}<p class="login-server-address"><Icon name="server" size={14} /><span>{address}</span></p>{/if}
</header>
<form class="auth-form" onsubmit={submit} aria-busy={busy}>
	<label class="field-label">
		<span class="field-caption">{$_('owner_recovery.code')}</span>
		<input class="w-field recovery-code" type="text" bind:value={code} bind:this={field} autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="120" required disabled={busy} aria-describedby="{uid}-code" />
		<span class="w-field-hint field-hint" id="{uid}-code">{$_('owner_recovery.code_hint')}</span>
	</label>
	<label class="field-label">
		<span class="field-caption">{$_('owner_recovery.password')}</span>
		<input class="w-field" type="password" bind:value={password} autocomplete="new-password" minlength="8" required disabled={busy} aria-describedby="{uid}-password" />
		<span class="w-field-hint field-hint" id="{uid}-password">{$_('login.password_hint')}</span>
	</label>
	<label class="field-label">
		<span class="field-caption">{$_('owner_recovery.again')}</span>
		<input class="w-field" type="password" bind:value={again} autocomplete="new-password" minlength="8" required disabled={busy} />
	</label>
	<p class="recovery-effect">{$_('owner_recovery.effect')}</p>
	<button type="submit" class="w-btn w-btn--primary w-btn--lg login-submit" aria-busy={busy} disabled={busy}>{$_(busy ? 'owner_recovery.working' : 'owner_recovery.submit')}</button>
</form>
{#if problem}
	<div class="w-notice error-message" role="alert"><Icon name="alert" size={16} /><p class="w-notice__title">{$_(problem)}</p></div>
{/if}
<p class="auth-alt-prompt"><button type="button" class="auth-link" disabled={busy} onclick={onback}>{$_('owner_recovery.back')}</button></p>

<style>
	.recovery-heading:focus { outline: none; }
	.login-auth-heading p.second { margin-top: 8px; }
	.recovery-code { font-family: var(--w-mono); }
	.recovery-effect { margin: 0; color: var(--w-mute); font: var(--w-t-small); }
</style>
