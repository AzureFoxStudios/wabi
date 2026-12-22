import { accountTokenSubject } from './apiRequest';
import { getAuthToken, getStoredDbUserId } from './authSession';

/**
 * The signed-in account's number for calls, or null when nobody is signed in.
 *
 * It comes from the sign-in itself, so it is the same number the server checks a participant
 * against. A guest has no stored account number on purpose: other screens read a stored number
 * as "a registered member", so it must not be saved for a guest just to make calls work.
 */
export function callAccountId(server?: string | null): number | null {
	const subject = Number(accountTokenSubject(getAuthToken(server)));
	if (Number.isSafeInteger(subject) && subject > 0) return subject;
	return getStoredDbUserId(server);
}
