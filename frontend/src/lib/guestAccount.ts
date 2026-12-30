import type { NoMediaHereError } from './noMediaHere';

/** A visitor without an account: the server marks them, and a visitor's record says it is not registered. */
export function isGuestAccount(user: { highestRole?: string | null; isRegistered?: boolean } | null | undefined): boolean {
	return user?.highestRole === 'guest' || user?.isRegistered === false;
}

/**
 * The words for a private conversation the server refused to start, or null when the answer was a
 * failure worth trying again. Only answers the server gives on purpose are listed here.
 */
export function dmRefusalKey(serverError: string): string | null {
	if (serverError === 'Guests cannot create DMs') return 'dm_hub.refused_guest';
	if (serverError === 'Choose a valid member' || serverError === 'Target must be an active registered user') return 'dm_hub.refused_target';
	if (serverError === 'This chat is still being cleared. Try again in a moment.') return 'dm_hub.still_clearing';
	return null;
}

/**
 * The words for a call that cannot start: this page gets no microphone, the server refused because
 * a guest asked, or another call is on or ringing. Null for any other failure. A guest may answer a
 * call and join one that is running; it never rings anybody. Starting a call (calling_impl_core.ts)
 * throws the last one without telling the person, so whoever starts it says it.
 */
export function callRefusalKey(error: unknown): string | null {
	if ((error as Error | null)?.name === 'NoMediaHereError') return (error as NoMediaHereError).key;
	const message = error instanceof Error ? error.message : '';
	if (message.endsWith('call is already active or ringing')) return 'dmconv.another_call';
	return message === 'Guests cannot call people' ? 'dm_hub.refused_guest_call' : null;
}
