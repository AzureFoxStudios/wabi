/** Deleting a private chat for oneself, or leaving a group: asked first, and the same in every menu that offers it. */
import { get } from 'svelte/store';
import { ensureChannelMembership } from '$lib/api/channelAccess';
import { RoomRefusedError } from '$lib/channelMembership';
import type { MenuEntry } from '$lib/components/context-menu/ContextMenu.svelte';
import { confirmAction } from '$lib/confirm';
import { groupMembership } from '$lib/groupAccess';
import { _ } from '$lib/i18n';
import type { Translate } from '$lib/i18n/translate';
import { layoutStore } from '$lib/layoutStore';
import { centerDmChannelId, selectedDmChannelId } from '$lib/layoutStoreStates';
import { getDmDirectoryKey } from '$lib/dmUserDirectory';
import { setPinnedDm } from '$lib/pinDms';
import { currentUser, deleteDM, leaveGroup, serverMembers, users } from '$lib/socket';
import type { Channel } from '$lib/socket-types';
import { showToast } from '$lib/toast';
import { hasBotMember } from './botSwitch';

/** Why somebody is still in the group, where that is known. After any other answer, and after none, they can be out all the same. */
const NOT_LEFT: Record<string, string> = { OFFLINE: 'bot_keys.not_sent', UNAUTHORIZED: 'member_ai.signed_out', CONFLICT: 'dm.leave_group_failed', UNAVAILABLE: 'dm.leave_group_failed' };

/** UNAVAILABLE is for somebody who is out of the group, and for trouble of the server's own. Asking to be let in tells the two apart. Null: nobody could say. A 401 is about the sign-in. */
const isOut = (groupId: string): Promise<boolean | null> =>
	ensureChannelMembership(groupId).then(() => false, (error) => (error instanceof RoomRefusedError && error.status !== 401 ? true : null));

/** Nobody but bots stays behind: the group ends then, with everything in it. */
export function isLastPerson(group: Channel): boolean {
	const me = get(currentUser);
	if (!me || !group.members) return false;
	const gone = new Set([me, ...[...get(serverMembers), ...get(users)].filter((person) => person.isBot === true)].map(getDmDirectoryKey));
	return group.members.every((id) => gone.has(id));
}

/** What somebody reads before they leave this group. */
export function leaveGroupBody(group: Channel, t: Translate): string {
	return t(isLastPerson(group) ? 'dm.leave_group_last' : 'dm.leave_group_body', { values: { name: group.name || t('dm.this_group') } });
}

/** The server's answer closes every view of it. One it refuses, for example of somebody who is timed out, stays open and says why. */
export async function leaveConversation(channel: Channel): Promise<void> {
	const words = get(_);
	if (channel.type === 'group') {
		const realm = groupMembership.realm()!;
		if (!(await confirmAction({
			title: words('dm.leave_group_title'),
			body: leaveGroupBody(channel, words),
			confirm: words('dm.leave_group_confirm'),
			danger: true
		}))) return;
		try {
			await leaveGroup(channel.id);
		} catch (error) {
			console.error('[DMs] leaving the group failed', error);
			const code = (error as { code?: string } | null)?.code ?? '';
			const out = code === 'UNAVAILABLE' && await isOut(channel.id);
			if (!out) return showToast(words(out === null ? 'member_ai.unsure' : NOT_LEFT[code] ?? 'member_ai.unsure'), 'error');
			// They left on another device meanwhile, or somebody took them out. It closes here as after leaving.
			groupMembership.revoke(channel.id, null, realm);
			showToast(words('dm.leave_group_gone'), 'info');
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
			showToast(words('dm.delete_waits'), 'info');
		}
	}
	setPinnedDm(channel.id, false);
}

/** The row for it, last in the menu of a chat. */
export function leaveRow(channel: Channel, t: Translate): MenuEntry {
	const group = channel.type === 'group';
	return { id: 'remove', label: t(group ? 'dm.leave_group_confirm' : 'dm.delete_confirm'), icon: group ? 'logout' : 'trash', danger: true, onSelect: () => void leaveConversation(channel) };
}
