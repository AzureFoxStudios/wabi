/**
 * The owner's `bot_activity_log` setting: whether the bot log the owner reads keeps the ids of
 * private chats. The server decides; anything but a real `true` reads as off (ids left out).
 */
export function keepsPrivateChatIds(config: unknown): boolean {
	return Boolean(config && typeof config === 'object' && (config as Record<string, unknown>).keepPrivateChatIds === true);
}

/** What a failed save is called. A status means the server answered; its raw text is never shown. */
export function botLogSaveNoteKey(error: unknown): string {
	return typeof (error as { status?: unknown } | null)?.status === 'number' ? 'pc.botlog_refused' : 'pc.botlog_error';
}
