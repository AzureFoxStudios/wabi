<script lang="ts">
	/** The window behind "Invite a friend" in the channel list. The place this computer runs has its own page for it. */
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { _ } from '$lib/i18n';
	import { getPublicAuthPolicy } from '$lib/api/config';
	import { canUseDesktopHosting, hostCommand, type HostStatus } from '$lib/desktopHosting';
	import { activeServerUrl } from '$lib/serverUrl';
	import { currentUser } from '$lib/socket';
	import BaseModal from './BaseModal.svelte';
	import InviteLinkRow from './settings/InviteLinkRow.svelte';

	let { onclose }: { onclose: () => void } = $props();

	/** Null while the server has not said who may make an account. */
	let shut = $state<boolean | null>(null);
	let asked = $state(false);
	onMount(() => {
		const server = $activeServerUrl;
		void (async () => {
			if (await canUseDesktopHosting().catch(() => false)) {
				const host = await hostCommand<HostStatus>('host_status').catch(() => null);
				if (host?.localUrl === server) { onclose(); void goto('/host#invite'); return; }
			}
			const policy = await getPublicAuthPolicy(server);
			shut = policy ? !policy.allowRegister : null;
			asked = true;
		})();
	});
</script>

<BaseModal isOpen onClose={onclose} title={$_('host_page.invite_friend')} size="md" padded closeLabel={$_('common.close')}>
	{#if !asked}<p role="status">{$_('host_page.moment')}</p>
	{:else if shut}<p>{$_('owner_reminder.invite_shut')}</p>
	{:else}<div class="invite-friend"><InviteLinkRow role={$currentUser?.highestRole} /></div>{/if}
</BaseModal>

<style>
	/* In Settings the button stands beside the text. Here the link needs the width. */
	.invite-friend :global(.w-srow) {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		justify-items: stretch;
		gap: 16px;
		padding: 0;
		border: 0;
	}
	.invite-friend :global(.w-srow__control) {
		justify-self: start;
	}
</style>
