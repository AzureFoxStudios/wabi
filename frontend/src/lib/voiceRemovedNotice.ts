export const VOICE_REMOVED_EVENT = 'wabi-voice-removed';

/**
 * `voice-self-kicked` ends this device's voice session. The server names the person when a
 * moderator removed them; when a breakout room closed under them it names only the room, and
 * nobody is to be told a moderator did it. Returns the room to name, or null.
 */
export function roomLeftByModerator(payload: { channelId?: string; userId?: string | number } | undefined): string | null {
	return payload?.channelId && payload.userId !== undefined && payload.userId !== null ? payload.channelId : null;
}

/** The sentence for the person who was removed. */
export function voiceRemovedText(
	channelId: string,
	rooms: ReadonlyArray<{ id: string; name: string }>,
	t: (id: string, options?: { values?: Record<string, string> }) => string
): string {
	const name = rooms.find((room) => room.id === channelId)?.name;
	return name ? t('calls.removed_by_moderator', { values: { room: name } }) : t('calls.removed_by_moderator_unnamed');
}
