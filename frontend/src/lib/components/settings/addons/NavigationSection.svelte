<script lang="ts">
	import { _ } from '$lib/i18n';
	import {
		displayEnhancementSettingsStore,
		setBetterFriendListEnabled, setBetterNsfwTagEnabled,
		setHideMutedCategoriesEnabled
	} from '$lib/displayEnhancements';
	import { activeServerSettings, clearServerMutedChannelIds } from '$lib/serverSettings';
	import { confirmAction } from '$lib/confirm';
	import AddonRow from './AddonRow.svelte';

	export let localAddonControlMatches: (controlId: string) => boolean;


	let hideMutedCategoriesEnabled = false;
	let betterNsfwTagEnabled = true;
	let betterFriendListEnabled = true;
	let mutedChannelCount = 0;

	$: hideMutedCategoriesEnabled = $displayEnhancementSettingsStore.hideMutedCategoriesEnabled;
	$: betterNsfwTagEnabled = $displayEnhancementSettingsStore.betterNsfwTagEnabled;
	$: betterFriendListEnabled = $displayEnhancementSettingsStore.betterFriendListEnabled;
	$: mutedChannelCount = $activeServerSettings.mutedChannelIds.length;

	function toggleHideMutedCategoriesAddon(): void {
		setHideMutedCategoriesEnabled(!hideMutedCategoriesEnabled);
	}

	async function clearMutedChannelsAddon(): Promise<void> {
		const confirmed = await confirmAction({
			title: $_('addon_navigation.unmute_title'),
			body: $_('addon_navigation.unmute_body'),
			confirm: $_('addon_navigation.unmute_all'),
			danger: true
		});
		if (confirmed) clearServerMutedChannelIds();
	}

	function toggleBetterNsfwTagAddon(): void {
		setBetterNsfwTagEnabled(!betterNsfwTagEnabled);
	}

	function toggleBetterFriendListAddon(): void {
		setBetterFriendListEnabled(!betterFriendListEnabled);
	}
</script>

{#if localAddonControlMatches('hide_muted_categories')}
	<AddonRow
		id="hide_muted_categories"
		label={$_('addon_navigation.muted_label')}
		description={$_('addon_navigation.muted_desc')}
		enabled={hideMutedCategoriesEnabled}
		onToggle={toggleHideMutedCategoriesAddon}
	>
		{#snippet preferences()}
			<div class="addon-note">{$_(mutedChannelCount === 0 ? 'addon_navigation.muted_none' : mutedChannelCount === 1 ? 'addon_navigation.muted_one' : 'addon_navigation.muted_many', { values: { count: mutedChannelCount } })}</div>
			<div class="addon-actions">
				<button
					class="w-btn w-btn--sm"
					on:click={clearMutedChannelsAddon}
					disabled={mutedChannelCount === 0}
				>
					{$_('addon_navigation.unmute_all')}
				</button>
			</div>
		{/snippet}
	</AddonRow>
{/if}

{#if localAddonControlMatches('better_nsfw_tag')}
	<AddonRow
		id="better_nsfw_tag"
		label={$_('addon_navigation.adult_label')}
		description={$_('addon_navigation.adult_desc')}
		enabled={betterNsfwTagEnabled}
		onToggle={toggleBetterNsfwTagAddon}
	/>
{/if}

{#if localAddonControlMatches('better_friend_list')}
	<AddonRow
		id="better_friend_list"
		label={$_('addon_navigation.people_label')}
		description={$_('addon_navigation.people_desc')}
		enabled={betterFriendListEnabled}
		onToggle={toggleBetterFriendListAddon}
	/>
{/if}
