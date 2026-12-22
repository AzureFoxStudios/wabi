/** A visitor without an account: the server marks them, and a visitor's record says it is not registered. */
export function isGuestAccount(user: { highestRole?: string | null; isRegistered?: boolean } | null | undefined): boolean {
	return user?.highestRole === 'guest' || user?.isRegistered === false;
}

/**
 * The words for a private conversation the server refused to start, or null when the answer was a
 * failure worth trying again. Only refusals the server makes on purpose are listed here.
 */
export function dmRefusalKey(serverError: string): string | null {
	if (serverError === 'Guests cannot create DMs') return 'dm_hub.refused_guest';
	if (serverError === 'Choose a valid member' || serverError === 'Target must be an active registered user') return 'dm_hub.refused_target';
	return null;
}
