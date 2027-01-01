import { derived } from 'svelte/store';
import { channels } from './channelStore';
import { looksLikePrivateConversationId } from './e2eeChannelPolicy';
import { canPinMessage } from './messagePermissions';
import { currentUser, serverMembers, users } from './presenceIdentity';
import type { Message } from './socket-types';
import { staffPeerActions } from './staffPeerActions';
import { voiceMemberRole } from './voiceModerationRank';

/** `$canPinIn(channelId, message)`: whether to offer Pin or Unpin; follows roles, roster and the owner's switch. */
export const canPinIn = derived(
	[currentUser, users, serverMembers, staffPeerActions, channels],
	([$me, $users, $members, $peer, $channels]) => (channelId: string, message: Pick<Message, 'userId'>): boolean => {
		const type = $channels.find((channel) => channel.id === channelId)?.type;
		const mine = Boolean($me) && (message.userId === $me?.id ||
			($me?.dbUserId != null && (message.userId === `user-${$me.dbUserId}` || message.userId === String($me.dbUserId))));
		return canPinMessage({
			actorRole: $me?.highestRole,
			ownMessage: mine,
			authorRole: voiceMemberRole(message.userId, $users, $members),
			privateConversation: type === 'dm' || type === 'group' || looksLikePrivateConversationId(channelId),
			peerSwitch: $peer.state !== 'ready' ? 'unknown' : $peer.adminsOnAdmins ? 'on' : 'off'
		});
	}
);
