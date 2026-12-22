/** What to do after the server refused this session's token and one quiet refresh was tried. */
export type AuthRejectionOutcome =
	/** The refresh gave a fresh token: connect again, the person sees nothing. */
	| 'reconnect'
	/** The server ended a guest's visit: back to the sign-in page, saying so. */
	| 'guest_ended'
	/** The server refused the refresh too, so no tokens are left: sign in again. */
	| 'session_expired'
	/** The refresh did not get through, but it can be tried again: keep the tokens, connect later. */
	| 'retry'
	/** Nothing to renew with and nothing proves the token is bad. Nothing is thrown away. */
	| 'keep';

export function authRejectionOutcome(state: {
	refreshed: boolean;
	/** Another token is stored than the one refused, for example after changing the password. */
	replaced: boolean;
	hasAccessToken: boolean;
	hasRefreshToken: boolean;
	/** This tab joined as a temporary guest. */
	temporaryGuest: boolean;
}): AuthRejectionOutcome {
	if (state.refreshed || (state.replaced && state.hasAccessToken)) return 'reconnect';
	// A guest has no refresh token, so the refused access token was all there was. It stays in
	// storage, which is why "no token stored" alone left guests in an app that could never connect.
	if (state.temporaryGuest && !state.hasRefreshToken) return 'guest_ended';
	if (!state.hasAccessToken) return 'session_expired';
	return state.hasRefreshToken ? 'retry' : 'keep';
}
