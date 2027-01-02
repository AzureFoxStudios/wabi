/** A guest becomes a member: the same account, with a password. What this device holds for them goes along. */
import { get } from 'svelte/store';
import { keepPlace, login } from './api/auth';
import { setRefreshToken } from './api/authRefresh';
import {
	authSessionGeneration, browserRemembersSignIn, setAuthToken, setPersistentAuthToken, setStoredDbUserId, setStoredUsername,
	setTemporaryGuestSession, signInIsRemembered
} from './authSession';
import { draftsGoAlong } from './composerDrafts';
import { guestPlace, whileKeeping } from './guestPlace';
import { findInvitation, parseInvitation } from './hostInvites';
import { plainProblem, PlainProblem, type KnownAnswers, type Problem } from './hosting/plainProblem';
import { moveNotebook } from './notes/db';
import { accountNotebook, guestNotebook } from './notes/scope';
import { getServerUrl } from './serverUrl';
import { noAnswer } from './signingIn';
import { socketManager } from './socketConnection';
import { saveThemeRecord } from './theme/themeRecord';
import type { AuthResponse } from '../../../shared/userContracts';

const KNOWN: KnownAnswers = [
	['An invite is required to register', 'guest_place.problem_invitation'],
	['New registrations temporarily require an invitation', 'guest_place.problem_invitation'],
	['Invitation is invalid, expired, revoked or already used', 'guest_place.problem_used_up'],
	['Registration is closed on this server', 'guest_place.problem_closed'],
	['Nobody can join right now', 'guest_place.problem_closed'],
	['Guest sign-in is no longer valid', 'guest_place.problem_ended']
];
export const keepingProblem = (cause: unknown): Problem => {
	const own = plainProblem(cause, 'guest_place.problem_unknown', KNOWN);
	return own.text === 'guest_place.problem_unknown' ? plainProblem(cause, own.text) : own;
};

/** The secret in an invitation somebody pasted, alone or with the message around it. */
export function invitationSecret(pasted: string): string {
	const link = findInvitation(pasted);
	if (!link) throw new PlainProblem('join_page.problem_link');
	return parseInvitation(link).token;
}

/** The answer can get lost after the server has done it. Then the new password already opens the account. */
async function memberAccount(name: string, password: string, secret: string | undefined): Promise<AuthResponse> {
	try {
		return await keepPlace(password, secret);
	} catch (cause) {
		const before = (cause as { status?: number })?.status === 409;
		if (!before && !noAnswer(cause)) throw cause;
		try {
			return await login(name, password);
		} catch (again) {
			if (before && !noAnswer(again)) throw new PlainProblem('guest_place.problem_kept_before');
			throw new PlainProblem('guest_place.problem_no_answer');
		}
	}
}

/** Resolves with what could not go along, or null when they signed out in the meantime. */
export function keepMyPlace(name: string, password: string, secret?: string): Promise<{ notesLeft: boolean } | null> {
	return whileKeeping((async () => {
		const server = getServerUrl();
		const generation = authSessionGeneration(server);
		// What the browser remembers of somebody else stays.
		const remember = signInIsRemembered(server) || !browserRemembersSignIn(server);
		const account = await memberAccount(name, password, secret);
		const gone = () => getServerUrl() !== server || authSessionGeneration(server) !== generation;
		if (gone()) return null;
		let notesLeft = false;
		try { await moveNotebook(await guestNotebook(server, account.user.id), accountNotebook(server, account.user.id)); }
		catch (error) { notesLeft = true; console.warn('[guest] the notes on this device stayed behind:', error); }
		if (gone()) return null;

		setAuthToken(account.accessToken, server);
		setRefreshToken(account.refreshToken ?? null, server);
		setTemporaryGuestSession(false, server);
		setStoredDbUserId(account.user.id, server);
		setStoredUsername(account.user.username, server);
		if (remember) setPersistentAuthToken(account.accessToken, server);
		try { localStorage.setItem('wabi_has_logged_in', 'true'); } catch { /* the next start asks for the password */ }
		draftsGoAlong();
		guestPlace.set(null);
		socketManager.continueAs(account.accessToken);
		// A guest's look lay on this device only.
		void saveThemeRecord().catch(() => undefined);
		void import('./pwa/pushClient').then((push) => push.autoSubscribePush()).catch(() => undefined);
		return { notesLeft };
	})());
}
