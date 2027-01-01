/**
 * Message actions the server refuses, mirrored so the app does not offer them. The server stays
 * the authority; where the client cannot know an answer, the action is offered.
 */

import { voiceModeratorOutranks } from './voiceModerationRank';
import { isLiveRetention } from '../../../shared/messageRetention.js';

/**
 * Guests cannot react (socketio/media_reactions_signaling.rs, `on_add_emoji_reaction`). Nor does anybody
 * in a live room: the server writes a reaction to its disk and keeps it after its message is gone.
 */
export function canReactToMessages(user: { isRegistered?: boolean } | null | undefined, room?: { autoDeleteAfter?: unknown } | null): boolean {
	return user?.isRegistered !== false && !isLiveRetention(room?.autoDeleteAfter);
}

/** The owner and admins tie the reactions of a message to roles: in a shared room, where a message can carry reactions. */
export function canLinkRolesToReactions(user: { isRegistered?: boolean; highestRole?: string | null } | null | undefined, room?: { type?: string | null; autoDeleteAfter?: unknown } | null): boolean {
	return ['owner', 'admin'].includes((user?.highestRole ?? '').toLowerCase()) && room?.type !== 'dm' && room?.type !== 'group' && canReactToMessages(user, room);
}

/** Guests cannot vote on forum posts: the server refuses and counts nothing. */
export function canVoteOnPosts(user: { isRegistered?: boolean } | null | undefined): boolean {
	return user?.isRegistered !== false;
}

/**
 * Who may pin or unpin a message (socketio/group_members_messages.rs, `on_toggle_pin`). In a DM or
 * group: everyone in it. In a community channel only the owner and admins, and an admin pins their
 * own message or one by someone they strictly outrank; with the owner's "Admins can act on other
 * admins" switch on, also another admin's.
 */
export function canPinMessage(input: {
	actorRole: string | null | undefined;
	ownMessage: boolean;
	/** Undefined when the author is not in any list this client has. */
	authorRole: string | null | undefined;
	privateConversation: boolean;
	/** The owner's switch, or `unknown` while it has not been read. */
	peerSwitch: 'on' | 'off' | 'unknown';
}): boolean {
	const actor = (input.actorRole ?? '').toLowerCase();
	if (input.privateConversation || !actor || actor === 'owner') return true;
	if (actor !== 'admin') return false;
	if (input.ownMessage || !input.authorRole) return true;
	return voiceModeratorOutranks(actor, input.authorRole, input.peerSwitch !== 'off');
}
