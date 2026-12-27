import { getAuthToken, getGuestSessionId } from '$lib/authSession';
import { getServerUrl } from '$lib/serverUrl';

/** The sign-in of this person on this server. */
export function signIn(): Record<string, string> {
	const token = getAuthToken(), sessionId = token ? null : getGuestSessionId();
	if (token) return { Authorization: `Bearer ${token}` };
	return sessionId ? { 'X-Session-Id': sessionId } : {};
}

/**
 * The whole address of a board's file on this server, with the headers for the request. Null for any
 * other address: a board's files come from its own server.
 */
export function boardFile(address: string): { url: string; headers: Record<string, string> } | null {
	try {
		const server = getServerUrl(), url = new URL(address, server);
		return /^https?:$/.test(url.protocol) && url.origin === new URL(server).origin ? { url: url.href, headers: signIn() } : null;
	} catch {
		return null;
	}
}
