<script lang="ts">
	/** Settings › Admin › Who can join, while it is Invite only: the owner makes a one-use link here. */
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { getAuthToken } from '$lib/authSession';
	import { activeServerUrl } from '$lib/serverUrl';
	import { canUseDesktopHosting, hostCommand, type HostStatus } from '$lib/desktopHosting';
	import { canCreateInvites, canShareServerAddress, createInviteLink } from '$lib/inviteLink';

	let { role }: { role: string | null | undefined } = $props();

	let link = $state('');
	let expiresAt = $state(0);
	let busy = $state(false);
	let copied = $state(false);
	let error = $state('');
	let field = $state<HTMLInputElement | null>(null);
	const allowed = $derived(canCreateInvites(role));
	const shareable = $derived(canShareServerAddress($activeServerUrl));
	/** The place this app runs itself: its own address leads nobody here, the hosting page finds one that does. */
	let ownUrl = $state<string | null>(null);
	const own = $derived(!!ownUrl && ownUrl === $activeServerUrl);
	onMount(() => {
		void (async () => {
			if (await canUseDesktopHosting()) ownUrl = (await hostCommand<HostStatus>('host_status')).localUrl;
		})().catch(() => { /* then the row says which addresses work */ });
	});

	async function create(): Promise<void> {
		const server = $activeServerUrl;
		const token = getAuthToken(server);
		if (busy || !token) return;
		busy = true;
		error = '';
		copied = false;
		try {
			const made = await createInviteLink(server, token);
			if (server !== $activeServerUrl) return;
			({ link, expiresAt } = made);
		} catch (cause) {
			console.warn('[Admin] invite link failed:', cause);
			error = $_('ast.invite_link_failed');
		} finally {
			busy = false;
		}
	}

	async function copy(): Promise<void> {
		error = '';
		try {
			await navigator.clipboard.writeText(link);
			copied = true;
		} catch {
			// Plain http has no clipboard access: leave the link selected so it can be copied by hand.
			field?.select();
			error = $_('ast.invite_link_copy_failed');
		}
	}
</script>

<div class="w-srow">
	<div class="w-srow__text">
		<p class="w-srow__label" id="admin-invite-link">{$_('ast.invite_link')}</p>
		<p class="w-srow__hint">
			{#if !allowed}{$_('ast.invite_link_owner_only')}
			{:else if own}{$_('ast.invite_link_own')}
			{:else if !shareable}{$_('ast.invite_link_address', { values: { address: $activeServerUrl } })}
			{:else}{$_('ast.invite_link_hint')}{/if}
		</p>
		{#if link}
			<div class="invite-link">
				<input class="w-field" type="text" readonly value={link} bind:this={field} aria-labelledby="admin-invite-link" onfocus={(event) => event.currentTarget.select()} />
				<button type="button" class="w-btn" onclick={copy}>{copied ? $_('host_page.copied') : $_('ast.invite_link_copy')}</button>
			</div>
			<p class="w-srow__hint" role="status">{$_('ast.invite_link_until', { values: { date: new Date(expiresAt).toLocaleString() } })}</p>
		{/if}
		{#if error}<p class="invite-error" role="alert">{error}</p>{/if}
	</div>
	{#if allowed && own}
		<div class="w-srow__control"><a class="w-btn" href="/host#invite">{$_('host_page.invite_friend')}</a></div>
	{:else if allowed && shareable}
		<div class="w-srow__control">
			<button type="button" class="w-btn" disabled={busy} aria-busy={busy} onclick={create}>{link ? $_('ast.invite_link_another') : $_('ast.invite_link_create')}</button>
		</div>
	{/if}
</div>

<style>
	.invite-link {
		display: flex;
		gap: 0.5rem;
		margin-top: 0.5rem;
	}

	.invite-link input {
		flex: 1;
		min-width: 0;
	}

	.invite-error {
		margin: 0.35rem 0 0;
		color: var(--w-danger);
	}
</style>
