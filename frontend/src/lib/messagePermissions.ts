/**
 * Message actions the server refuses, mirrored so the app does not offer them. The server stays
 * the authority; where the client cannot know an answer, the action is offered.
 */

import { voiceModeratorOutranks } from './voiceModerationRank';

/** Guests cannot react (socketio/media_reactions_signaling.rs, `on_add_emoji_reaction`). */
export function canReactToMessages(user: { isRegistered?: boolean } | null | undefined): boolean {
	return user?.isRegistered !== false;
}

/** Guests cannot vote on forum posts: the server refuses and counts nothing. */
export function canVoteOnPosts(user: { isRegistered?: boolean } | null | undefined): boolean {
	return user?.isRegistered !== false;
}

/**
 * Who may pin or unpin a message (socketio/group_members_messages.rs, `on_toggle_pin`): only the
 * owner and admins. In a community channel an admin pins their own message, or one by someone they
 * strictly outrank; with the owner's "Admins can act on other admins" switch on, also another
 * admin's. In a DM or group the rank rule does not apply.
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
	if (!actor || actor === 'owner') return true;
	if (actor !== 'admin') return false;
	if (input.ownMessage || input.privateConversation || !input.authorRole) return true;
	return voiceModeratorOutranks(actor, input.authorRole, input.peerSwitch !== 'off');
}
