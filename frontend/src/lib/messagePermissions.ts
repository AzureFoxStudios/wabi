/**
 * Message actions the server refuses, mirrored so the app does not offer them. The server stays
 * the authority; where the client cannot know an answer, the action is offered.
 */

/** Guests cannot react (socketio/media_reactions_signaling.rs, `on_add_emoji_reaction`). */
export function canReactToMessages(user: { isRegistered?: boolean } | null | undefined): boolean {
	return user?.isRegistered !== false;
}
