/** What to do after the server refused this session's token and one quiet refresh was tried. */
export type AuthRejectionOutcome =
	/** The refresh gave a fresh token: connect again, the person sees nothing. */
	| 'reconnect'
	/** The server ended a guest's visit: back to the sign-in page, saying so. */
	| 'guest_ended'
	/** The server refused the refresh too, so no tokens are left: sign in again. */
	| 'session_expired'
	/** The refresh did not get through. The tokens may still be good, so nothing is thrown away. */
	| 'keep';

export function authRejectionOutcome(state: {
	refreshed: boolean;
	hasAccessToken: boolean;
	hasRefreshToken: boolean;
	/** This tab joined as a temporary guest. */
	temporaryGuest: boolean;
}): AuthRejectionOutcome {
	if (state.refreshed) return 'reconnect';
	// A guest has no refresh token, so the refused access token was all there was. It stays in
	// storage, which is why "no token stored" alone left guests in an app that could never connect.
	if (state.temporaryGuest && !state.hasRefreshToken) return 'guest_ended';
	return state.hasAccessToken ? 'keep' : 'session_expired';
}
