<!-- The owner signs in on their own computer, to invite somebody. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import PasswordField from '$lib/components/ui/PasswordField.svelte';

	let { busy = false, disabled = false, first = false, onsubmit }: { busy?: boolean; disabled?: boolean; first?: boolean; onsubmit: (name: string, password: string) => Promise<void> } = $props();
	let name = $state('');
	let password = $state('');
</script>

<form onsubmit={(event) => { event.preventDefault(); void onsubmit(name.trim(), password).finally(() => (password = '')); }}>
	<label class="w-label" for="signin-name">{$_('join_page.name')}</label>
	<input class="w-field" id="signin-name" bind:value={name} required disabled={disabled} autocomplete="username" autocapitalize="none" spellcheck="false" data-first={first || undefined} />
	<label class="w-label" for="signin-password">{$_('login.auth.password_placeholder')}</label>
	<PasswordField id="signin-password" bind:value={password} required disabled={disabled} autocomplete="current-password" />
	<button class="w-btn w-btn--lg" class:w-btn--primary={first} aria-busy={busy} {disabled}><span class="w-btn__swap"><span>{$_('host_page.sign_in')}</span><span>{$_('host_page.busy_signing_in')}</span></span></button>
</form>
