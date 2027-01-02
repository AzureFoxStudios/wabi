/**
 * E2EE v1 is intentionally scoped to private conversations. Known shared
 * channel types must never probe the private-room endpoint. Unknown channel
 * types remain fail-closed by attempting the E2EE path instead of assuming
 * plaintext is safe.
 */
export function shouldAttemptE2eeForChannelType(channelType: string | null | undefined): boolean {
	if (!channelType) return true;
	return channelType === 'dm' || channelType === 'group';
}

/** DM and group ids the server mints ('dm-…', 'dm_…', 'group-…'). */
export function looksLikePrivateConversationId(channelId: string): boolean {
	return channelId.startsWith('dm-') || channelId.startsWith('dm_') || channelId.startsWith('group-');
}
