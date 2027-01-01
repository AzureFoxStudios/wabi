/**
 * Server refusals that have no dedicated handler and are shown to the user as a toast
 * (`wabi-socket-error`, see socketErrorToasts.ts) rather than failing silently.
 */
export const SURFACED_SOCKET_ERRORS = [
	'create-thread-error',
	'reorder-channels-error',
	'pin-channel-error',
	'reaction-error',
	'unpin-channel-error',
	'ban-error',
	'kick-error',
	'group-error',
	'add-member-error',
	'avatar-error',
	'join-error',
	'sync-error',
	'wiki-error',
	'forum-error',
	'incident-error',
	'voice-channel-kick-error',
	'voice-mute-error',
	'voice-unmute-error',
	'voice-deafen-error',
	'voice-undeafen-error',
	'move-user-to-voice-channel-error',
	'breakout-rooms-error',
	'delete-emoji-error',
	// Only when thousands of events wait. A message and a saved board also get their own answer.
	'rate-limited',
	// Without a WebSocket: one request was larger than the server takes. The connection stays.
	'request-too-large'
] as const;
