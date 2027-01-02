<script lang="ts">
	import { _ } from '$lib/i18n';
	import { displayEnhancementSettingsStore, setFriendNotificationsEnabled, setFriendNotificationsTrackedOnly } from '$lib/displayEnhancements';
	import { clearAllTrackedPersonStatusAlerts, trackedStatusAlertPersonCountStore } from '$lib/peopleTracker';
	import { confirmAction } from '$lib/confirm';
	import AddonRow from './AddonRow.svelte';
	import Switch from '../../ui/Switch.svelte';

	export let localAddonControlMatches: (controlId: string) => boolean;


	let friendNotificationsEnabled = false;
	let friendNotificationsTrackedOnly = true;

	$: friendNotificationsEnabled = $displayEnhancementSettingsStore.friendNotificationsEnabled;
	$: friendNotificationsTrackedOnly = $displayEnhancementSettingsStore.friendNotificationsTrackedOnly;

	function toggleFriendNotificationsAddon(): void {
		setFriendNotificationsEnabled(!friendNotificationsEnabled);
	}

	function toggleFriendNotificationsTrackedOnlyAddon(): void {
		setFriendNotificationsTrackedOnly(!friendNotificationsTrackedOnly);
	}

	async function clearFriendNotificationTrackedUsers(): Promise<void> {
		const confirmed = await confirmAction({
			title: $_('addon_alerts.clear_title'),
			body: $_('addon_alerts.clear_body'),
			confirm: $_('addon_alerts.clear_confirm'),
			danger: true
		});
		if (confirmed) clearAllTrackedPersonStatusAlerts();
	}
</script>

{#if localAddonControlMatches('friend_notifications')}
	<AddonRow
		id="friend_notifications"
		label={$_('addon_alerts.label')}
		description={$_('addon_alerts.desc')}
		enabled={friendNotificationsEnabled}
		onToggle={toggleFriendNotificationsAddon}
	>
		{#snippet preferences()}
			<div class="addon-option">
				<span class="addon-option__label" id="addon-opt-status-list">{$_('addon_alerts.only_list')}</span>
				<Switch labelledby="addon-opt-status-list" checked={friendNotificationsTrackedOnly} disabled={!friendNotificationsEnabled} onchange={toggleFriendNotificationsTrackedOnlyAddon} />
			</div>
			<div class="addon-note">
				{$_($trackedStatusAlertPersonCountStore === 1 ? 'addon_alerts.list_one' : 'addon_alerts.list_many', { values: { count: $trackedStatusAlertPersonCountStore } })}
			</div>
			<div class="addon-actions">
				<button
					class="w-btn w-btn--sm"
					on:click={clearFriendNotificationTrackedUsers}
					disabled={$trackedStatusAlertPersonCountStore === 0}
				>
					{$_('addon_alerts.clear')}
				</button>
			</div>
		{/snippet}
	</AddonRow>
{/if}
