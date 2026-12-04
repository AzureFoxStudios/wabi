/**
 * Notices a person closed above a DM's composer, as `${channelId}:${kind}`. Shared by every
 * conversation view for this session, so a closed notice stays closed when the conversation is
 * reopened. Owner request (2026-12-03): one closable warning, and closed means closed.
 */
export const closedDmNotices = new Set<string>();
