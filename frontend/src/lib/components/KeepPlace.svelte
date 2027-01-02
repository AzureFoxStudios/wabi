<script lang="ts">
	/** A guest picks a password, and the same account goes on as a member's. */
	import { _ } from '$lib/i18n';
	import { guestPlace } from '$lib/guestPlace';
	import type { Problem } from '$lib/hosting/plainProblem';
	import { invitationSecret, keepingProblem, keepMyPlace } from '$lib/keepPlace';
	import { toast } from '$lib/toast';
	import BaseModal from './BaseModal.svelte';
	import Notice from './ui/Notice.svelte';
	import PasswordField from './ui/PasswordField.svelte';

	let { name, onclose }: { name: string; onclose: () => void } = $props();

	let password = $state('');
	let invitation = $state('');
	let busy = $state(false);
	let problem = $state<Problem | null>(null);
	/** The server wanted an invitation although it did not say so before: the rules changed meanwhile. */
	let asked = $state(false);
	const invited = $derived(asked || $guestPlace?.joining === 'invite');

	async function keep(event: SubmitEvent): Promise<void> {
		event.preventDefault();
		if (busy) return;
		problem = null;
		if (password.length < 8) { problem = { text: 'join_page.problem_password_short' }; return; }
		busy = true;
		try {
			const done = await keepMyPlace(name, password, invited ? invitationSecret(invitation) : undefined);
			password = '';
			if (done) {
				toast($_('guest_place.done', { values: { name } }), { tone: 'info' });
				if (done.notesLeft) toast($_('guest_place.notes_left'), { tone: 'warning' });
			}
			onclose();
		} catch (cause) {
			problem = keepingProblem(cause);
			if (problem.text === 'guest_place.problem_invitation') asked = true;
		} finally { busy = false; }
	}
</script>

<BaseModal isOpen={true} onClose={() => { if (!busy) onclose(); }} title={$_('guest_place.keep')} size="sm" padded closeLabel={$_('common.close')} initialFocus={invited ? '#keep-invitation' : '#keep-password'}>
	<form class="keep" onsubmit={keep}>
		<p>{$_('guest_place.what', { values: { name } })}</p>
		{#if invited}
			<label class="w-label" for="keep-invitation">{$_('guest_place.invitation')}</label>
			<span class="w-field"><input id="keep-invitation" bind:value={invitation} disabled={busy} autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="keep-invitation-hint" /></span>
			<p class="w-field-hint" id="keep-invitation-hint">{$_('guest_place.invitation_hint')}</p>
		{/if}
		<input class="sr-only" type="text" name="username" autocomplete="username" value={name} readonly tabindex="-1" aria-hidden="true" />
		<label class="w-label" for="keep-password">{$_('login.auth.password_placeholder')}</label>
		<PasswordField id="keep-password" bind:value={password} disabled={busy} autocomplete="new-password" enterkeyhint="go" invalid={problem?.text.includes('password') ?? false} aria-describedby="keep-password-hint" />
		<p class="w-field-hint" id="keep-password-hint">{$_('join_page.password_hint')}</p>
		{#if problem}<Notice title={$_(problem.text)} text={problem.detail} />{/if}
		<button class="w-btn w-btn--primary" aria-busy={busy} disabled={busy}>{$_(busy ? 'guest_place.keeping' : 'guest_place.keep')}</button>
	</form>
</BaseModal>

<style>
	.keep { display: grid; gap: 8px; }
	.keep p { margin: 0; }
	.keep > .w-label { margin-top: 8px; }
	.keep > button { justify-self: start; margin-top: 12px; }
</style>
