<script lang="ts">
	/** Admin › Channels: whether admins may delete channels (`channel_deletion`). Mounted in this one place. */
	import { _ } from '$lib/i18n';
	import { saveAdminPolicy } from '$lib/api/admin';
	import { channelDeletionPolicy } from '$lib/channelDeletionPolicy';
	import OwnerSwitchRow from './OwnerSwitchRow.svelte';
</script>

<OwnerSwitchRow
	id="channel-deletion"
	policy={channelDeletionPolicy}
	isOn={(relaxed) => relaxed}
	label={$_('channel_access.admins_delete')}
	hint={$_('channel_access.admins_delete_hint')}
	save={(token, on) => saveAdminPolicy(token, 'channel_deletion', { adminsMayDelete: on })}
/>
