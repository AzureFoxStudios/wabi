/** Deleting a private chat for oneself, or leaving a group: asked first, and the same in every menu that offers it. */
import { get } from 'svelte/store';
import type { MenuEntry } from '$lib/components/context-menu/ContextMenu.svelte';
import { confirmAction } from '$lib/confirm';
import { _ } from '$lib/i18n';
import type { Translate } from '$lib/i18n/translate';
import { layoutStore } from '$lib/layoutStore';
import { centerDmChannelId, selectedDmChannelId } from '$lib/layoutStoreStates';
import { setPinnedDm } from '$lib/pinDms';
import { deleteDM, leaveGroup, serverMembers, users } from '$lib/socket';
import type { Channel } from '$lib/socket-types';
import { showToast } from '$lib/toast';
import { hasBotMember } from './botSwitch';

/** The server's answer closes every view of it. One it refuses, for example of somebody who is timed out, stays open and says why. */
export async function leaveConversation(channel: Channel): Promise<void> {
	const words = get(_);
	if (channel.type === 'group') {
		if (!(await confirmAction({
			title: words('dm.leave_group_title'),
			body: words('dm.leave_group_body', { values: { name: channel.name || words('dm.this_group') } }),
			confirm: words('dm.leave_group_confirm'),
			danger: true
		}))) return;
		try {
			await leaveGroup(channel.id);
		} catch (error) {
			console.error('[DMs] leaving the group failed', error);
			// Without an answer they can be out all the same.
			const unknown = (error as { code?: string } | null)?.code === 'OUTCOME_UNKNOWN';
			return showToast(words(unknown ? 'member_ai.unsure' : 'dm.leave_group_failed'), 'error');
		}
	} else {
		const withBot = hasBotMember(channel.members ?? [], [...get(serverMembers), ...get(users)]);
		if (!(await confirmAction({
			title: words('dm.delete_title'),
			body: words(withBot ? 'dm.delete_body_bot' : 'dm.delete_body'),
			confirm: words('dm.delete_confirm'),
			danger: true
		}))) return;
		const result = await deleteDM(channel.id).catch((error) => {
			console.error('[DMs] deleting the chat could not be sent or kept for later', error);
			return null;
		});
		if (!result) return showToast(words('bot_keys.not_sent'), 'error');
		if (result.ok === false) return showToast(result.unanswered ? words('member_ai.unsure') : result.error, 'error');
		// Without a connection it goes with the next one, and nobody else closes it here.
		if (result.queued) {
			if (get(selectedDmChannelId) === channel.id) layoutStore.closeRightDm();
			if (get(centerDmChannelId) === channel.id) layoutStore.closeCenterDm();
		}
	}
	setPinnedDm(channel.id, false);
}

/** The row for it, last in the menu of a chat. */
export function leaveRow(channel: Channel, t: Translate): MenuEntry {
	const group = channel.type === 'group';
	return { id: 'remove', label: t(group ? 'dm.leave_group_confirm' : 'dm.delete_confirm'), icon: group ? 'logout' : 'trash', danger: true, onSelect: () => void leaveConversation(channel) };
}
