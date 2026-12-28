<script lang="ts">
	import { _ } from '$lib/i18n';
	import { onMount } from 'svelte';
	import { parseInvitation, type JoinInvitation } from '$lib/hostInvites';
	import { openCommunity, useCommunityAccount, type HostAccount } from '$lib/desktopHosting';
	import { checkCommunityForJoin } from '$lib/desktopHostFlow';
	import { initializeTheme } from '$lib/theme/initTheme';
	import Icon from '$lib/components/ui/Icon.svelte';
	import '../../styles/components/desktop-hosting.css';
	let invitation = $state<JoinInvitation | null>(null);
	let error = $state('');
	let username = $state('');
	/** The permanent name, as on the sign-in page: suggested from the display name until it is typed in. */
	let handle = $state('');
	let handleTyped = $state(false);
	$effect(() => { if (!handleTyped) handle = username.replace(/\s+/g, '').toLowerCase(); });
	let password = $state('');
	let repeated = $state('');
	let busy = $state(false);
	/** The server is busy with others who join; this page asks again by itself. */
	let waiting = $state(false);
	onMount(() => {
		void initializeTheme(false);
		try {
			const fragment = new URLSearchParams(location.hash.slice(1));
			invitation = parseInvitation(fragment.get('ticket') || location.href);
		} catch (e) { error = String(e).replace(/^Error: /, ''); }
		// Admission secrets belong in memory, never browser history or request URLs.
		history.replaceState(history.state, '', location.pathname + location.search);
	});
	async function accept() {
		if (!invitation || busy) return;
		if (password.length < 8 || password !== repeated) { error = $_('join_page.password_rule'); return; }
		const cleanHandle = handle.replace(/^@/, '').trim().toLowerCase();
		if (!/^[a-z][a-z0-9_]{1,31}$/.test(cleanHandle)) { error = $_('login.errors.handle_invalid'); return; }
		const target = invitation; busy = true; error = '';
		try {
			await checkCommunityForJoin(target.server);
			const ask = () => fetch(`${target.server}/api/auth/register`, {
				method: 'POST', headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ username: username.trim(), handle: cleanHandle, password, inviteToken: target.token }),
				redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(15000)
			});
			let response = await ask();
			// A whole class at the same moment: the server takes them one after another.
			for (let again = 0; response.status === 429 && again < 8; again++) {
				waiting = true;
				const seconds = Number((await response.json().catch(() => null))?.retryAfter) || 5;
				await new Promise((resolve) => setTimeout(resolve, Math.min(seconds, 10) * 1000 + Math.random() * 2000));
				response = await ask();
			}
			const result = await response.json();
			if (!response.ok) throw new Error(result.error || $_('join_page.refused'));
			useCommunityAccount(target.server, result as HostAccount);
			password = ''; repeated = ''; invitation = null;
			openCommunity(target.server);
		} catch (e) { error = String(e).replace(/^Error: /, ''); }
		finally { busy = false; waiting = false; }
	}
	async function signIn() {
		if (!invitation || busy) return;
		const server = invitation.server;
		busy = true; error = '';
		try { await checkCommunityForJoin(server); openCommunity(server); }
		catch (e) { error = String(e).replace(/^Error: /, ''); }
		finally { busy = false; }
	}
</script>

<svelte:head><title>{$_('join_page.title')}</title><meta name="referrer" content="no-referrer" /><meta name="robots" content="noindex" /></svelte:head>
<main class="desktop-communities">
	<header><p class="w-kicker">{$_('join_page.eyebrow')}</p><h1>{$_('join_page.heading')}</h1></header>
	{#if error}<div class="w-notice" role="alert"><Icon name="alert" /><p class="w-notice__text">{error}</p></div>{/if}
	{#if invitation}
		<section class="community-section" aria-labelledby="join-title"><h2 id="join-title">{$_('join_page.create_account')}</h2>
			<p>{$_('join_page.belongs_to')} <strong>{invitation.server}</strong>. {$_('join_page.confirm_community')}</p>
			{#if invitation.server.startsWith('http:')}<div class="w-notice w-notice--warn" role="note"><Icon name="alert" /><p class="w-notice__text">{$_('join_page.unencrypted')}</p></div>{/if}
			<form onsubmit={(event) => { event.preventDefault(); void accept(); }}>
				<label class="w-label" for="new-name">{$_('settings.sections.display_name')}</label><input class="w-field" id="new-name" bind:value={username} required minlength="2" maxlength="64" autocomplete="name" />
				<label class="w-label" for="new-handle">{$_('login.field_handle')}</label><input class="w-field" id="new-handle" bind:value={handle} oninput={() => (handleTyped = true)} required minlength="2" maxlength="33" autocomplete="username" autocapitalize="none" spellcheck="false" />
				<label class="w-label" for="new-password">{$_('login.auth.password_placeholder')}</label><input class="w-field" id="new-password" type="password" bind:value={password} required minlength="8" autocomplete="new-password" />
				<label class="w-label" for="repeat-password">{$_('join_page.repeat_password')}</label><input class="w-field" id="repeat-password" type="password" bind:value={repeated} required minlength="8" autocomplete="new-password" />
				{#if waiting}<p class="small" role="status">{$_('join_page.many_at_once')}</p>{/if}
				<div class="actions"><button class="w-btn w-btn--primary" disabled={busy}>{busy ? $_('login.guest.joining') : $_('join_page.accept')}</button></div>
			</form>
			<p class="small">{$_('join_page.one_member')}</p>
			<button class="w-btn" disabled={busy} onclick={signIn}>{$_('join_page.already_member')}</button>
		</section>
	{/if}
	<footer><a href="/host">{$_('join_page.my_communities')}</a></footer>
</main>
