<script lang="ts">
	/**
	 * The window behind "Invite a friend" in the channel list. The place this computer runs has its own page for it.
	 * That page lies outside the rooms, so opening it ends a call: whoever is in one gets everything here.
	 */
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { _ } from '$lib/i18n';
	import { isInCall } from '$lib/callingStateStores';
	import { canUseDesktopHosting, hostCommand, type HostStatus } from '$lib/desktopHosting';
	import { activeServerUrl } from '$lib/serverUrl';
	import BaseModal from './BaseModal.svelte';
	import ServerInvitations from './invitations/ServerInvitations.svelte';

	let { onclose }: { onclose: () => void } = $props();

	let asked = $state(false);
	onMount(() => {
		const server = $activeServerUrl;
		void (async () => {
			if (await canUseDesktopHosting().catch(() => false)) {
				const host = await hostCommand<HostStatus>('host_status').catch(() => null);
				if (host?.localUrl === server && !$isInCall) { onclose(); void goto('/host#invite'); return; }
			}
			asked = true;
		})();
	});
</script>

<BaseModal isOpen onClose={onclose} title={$_('host_page.invite_friend')} size="md" padded closeLabel={$_('common.close')}>
	{#if asked}<ServerInvitations making />{:else}<p role="status">{$_('host_page.moment')}</p>{/if}
</BaseModal>
