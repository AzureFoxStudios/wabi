<script lang="ts">
	import { _ } from '$lib/i18n';
	import {
		displayEnhancementSettingsStore, setRevealAllSpoilersEnabled, setRevealAllSpoilersMinRole,
		setSpoilerAllMessagesEnabled, type RevealAllSpoilersMinRole
	} from '$lib/displayEnhancements';
	import {
		activeServerSpoilAll, activeServerUnspoilAll,
		setServerSpoilAll, setServerUnspoilAll
	} from '$lib/serverSettings';
	import { getServerUrl } from '$lib/serverUrl';
	import AddonRow from './AddonRow.svelte';
	import Select from '../../ui/Select.svelte';

	export let localAddonControlMatches: (controlId: string) => boolean;

	const ROLES = ['guest', 'member', 'mod', 'admin', 'owner'] as const satisfies readonly RevealAllSpoilersMinRole[];

	// Reactive so switching servers updates the labels live.
	$: activeServerUrl = getServerUrl();
	$: activeServerHasSettings = $activeServerSpoilAll || $activeServerUnspoilAll;
	$: serverScopeMeta = activeServerHasSettings ? $_('addon_spoilers.changed', { values: { server: activeServerUrl } }) : activeServerUrl;

	$: spoilerAllMessagesEnabled = $displayEnhancementSettingsStore.spoilerAllMessagesEnabled;
	$: revealAllSpoilersEnabled = $displayEnhancementSettingsStore.revealAllSpoilersEnabled;
	$: revealAllSpoilersMinRole = $displayEnhancementSettingsStore.revealAllSpoilersMinRole;
	$: serverSpoilAll = $activeServerSpoilAll;
	$: serverUnspoilAll = $activeServerUnspoilAll;

	function toggleSpoilerAllMessages(): void {
		setSpoilerAllMessagesEnabled(!spoilerAllMessagesEnabled);
	}

	function toggleRevealAllSpoilersAddon(): void {
		setRevealAllSpoilersEnabled(!revealAllSpoilersEnabled);
	}

	function updateRevealAllSpoilersRole(role: string): void {
		if (role === 'guest' || role === 'member' || role === 'mod' || role === 'admin' || role === 'owner') {
			setRevealAllSpoilersMinRole(role as RevealAllSpoilersMinRole);
		}
	}

	function toggleServerSpoilAll(): void {
		setServerSpoilAll(!serverSpoilAll);
	}

	function toggleServerUnspoilAll(): void {
		setServerUnspoilAll(!serverUnspoilAll);
	}
</script>

{#if localAddonControlMatches('spoiler_all_messages')}
	<AddonRow
		id="spoiler_all_messages"
		label={$_('addon_spoilers.all_label')}
		description={$_('addon_spoilers.all_desc')}
		enabled={spoilerAllMessagesEnabled}
		onToggle={toggleSpoilerAllMessages}
	/>
{/if}

{#if localAddonControlMatches('reveal_all_spoilers')}
	<AddonRow
		id="reveal_all_spoilers"
		label={$_('addon_spoilers.reveal_label')}
		description={$_('addon_spoilers.reveal_desc')}
		enabled={revealAllSpoilersEnabled}
		onToggle={toggleRevealAllSpoilersAddon}
	>
		{#snippet preferences()}
			<div class="addon-field">
				<span class="w-label">{$_('addon_spoilers.min_role')}</span>
				<Select ariaLabel={$_('addon_spoilers.min_role')} options={ROLES.map((role) => ({ value: role, label: $_(`upop.role_${role}`) }))} value={revealAllSpoilersMinRole} onchange={(value) => updateRevealAllSpoilersRole(value)} disabled={!revealAllSpoilersEnabled} />
			</div>
		{/snippet}
	</AddonRow>
{/if}

{#if localAddonControlMatches('server_spoiler_all')}
	<AddonRow
		id="server_spoiler_all"
		label={$_('addon_spoilers.server_label')}
		description={$_('addon_spoilers.server_desc')}
		enabled={serverSpoilAll}
		badge={$_('emoji_tab.this_server')}
		meta={serverScopeMeta}
		onToggle={toggleServerSpoilAll}
	/>
{/if}

{#if localAddonControlMatches('server_unspoil_all')}
	<AddonRow
		id="server_unspoil_all"
		label={$_('addon_spoilers.show_label')}
		description={$_('addon_spoilers.show_desc')}
		enabled={serverUnspoilAll}
		badge={$_('emoji_tab.this_server')}
		meta={serverScopeMeta}
		onToggle={toggleServerUnspoilAll}
	/>
{/if}
