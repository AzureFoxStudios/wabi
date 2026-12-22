/**
 * Headers for the owner's /api/bot/* calls (the Project AI connection and Bot rooms). Creating
 * a bot and letting it into a room need the owner's password step-up (question 11), so only
 * those carry X-Stepup-Token; disable (revoke and clean-up) never does, and a removal from a
 * room passes none.
 */
const STEPPED_UP_PATHS = new Set(['create', 'project-access', 'channel-access']);

export function projectBotHeaders(path: string, accountToken: string | null, stepupToken?: string): Record<string, string> {
	const headers: Record<string, string> = { 'Content-Type': 'application/json', Authorization: `Bearer ${accountToken}` };
	if (stepupToken && STEPPED_UP_PATHS.has(path)) headers['X-Stepup-Token'] = stepupToken;
	return headers;
}
