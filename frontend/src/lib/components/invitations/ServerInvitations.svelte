<!-- The list of invitations for the server somebody is in, also when that server runs on this very computer. -->
<script lang="ts">
	import { _, currentLocale } from '$lib/i18n';
	import { getAuthToken } from '$lib/authSession';
	import { isInCall } from '$lib/callingStateStores';
	import { AWAY, sharedAddress } from '$lib/desktopHostFlow';
	import { canUseDesktopHosting, hostCommand, type HostStatus } from '$lib/desktopHosting';
	import { letter } from '$lib/hosting/letter';
	import { ownPlaceWay, serverWay, type Way } from '$lib/invitationWay';
	import { activeServerUrl } from '$lib/serverUrl';
	import Invitations from './Invitations.svelte';

	let { making = false }: { making?: boolean } = $props();

	let found = $state.raw<{ server: string; way: Way; scan?: string; shut: boolean } | null>(null);
	$effect(() => {
		const server = $activeServerUrl;
		let left = false;
		void (async () => {
			const host = await canUseDesktopHosting().catch(() => false) ? await hostCommand<HostStatus>('host_status').catch(() => null) : null;
			if (left) return;
			if (host?.localUrl !== server) { found = { server, way: serverWay(server), shut: false }; return; }
			const shared = host.sharing === 'lan' ? sharedAddress(localStorage, host) : null;
			found = {
				server, scan: $_('host_page.code_scan'), shut: host.sharing === 'local',
				way: ownPlaceWay({
					command: hostCommand, host, token: () => getAuthToken(server), store: localStorage, address: shared && shared !== AWAY ? shared : '',
					letter: (code, terms) => letter($_, $currentLocale, host.communityName || $_('host_page.community_on_computer'), code, terms)
				})
			};
		})();
		return () => { left = true; };
	});
</script>

{#if found}
	{#if found.shut}<p class="shut">{$_('invitations.own_shut')} <a href="/host#invite">{$_('invitations.own_open')}</a>{#if $isInCall}<br />{$_('invitations.ends_call')}{/if}</p>{/if}
	{#key found.server}<Invitations server={found.server} way={found.way} scan={found.scan} {making} own={found.scan !== undefined} />{/key}
{:else}<p role="status">{$_('common.loading')}</p>{/if}

<style>
	.shut { margin: 0 0 14px; color: var(--w-mute); font: var(--w-t-small); }
</style>
