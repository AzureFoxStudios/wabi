/** What the sign-in page does about a line on which answers come late, or not at all. */
import { RequestTimeoutError } from './apiRequest';
import type { AuthResponse } from '../../../shared/userContracts';

/** Nothing came back. The server may have done what was asked all the same. */
export function noAnswer(error: unknown): boolean {
	return error instanceof RequestTimeoutError || error instanceof TypeError;
}

/** The page itself took this long to get here: signing in needs the line for itself. */
const SLOW_AFTER_MS = 5000;

/**
 * While somebody types, the app behind the sign-in page can already come. On a slow line it would
 * stand in front of the sign-in, which then waits for all of it: there the app comes afterwards.
 */
export function appCanComeWhileTyping(pageTookMs: number): boolean {
	return pageTookMs < SLOW_AFTER_MS;
}

/**
 * Whether answers come quickly. A page that opened from the device says nothing about that, so then it
 * is what the server has answered so far. Nothing yet counts as slow.
 */
export function lineIsQuick(pageTookMs: number): boolean {
	if (typeof performance === 'undefined') return false;
	if (!navigator.serviceWorker?.controller) return appCanComeWhileTyping(pageTookMs);
	const answers = performance.getEntriesByType('resource').filter((one) => one.name.includes('/api/') && one.duration > 0);
	return answers.length > 0 && answers.every((one) => one.duration < 1500);
}

/** Calls `run` once it is known that the line is quick: now, or when an answer of the server shows it. */
export function onceLineIsQuick(run: () => void): () => void {
	const pageTookMs = performance.now();
	if (lineIsQuick(pageTookMs)) {
		run();
		return () => {};
	}
	try {
		const observer = new PerformanceObserver(() => {
			if (!lineIsQuick(pageTookMs)) return;
			observer.disconnect();
			run();
		});
		observer.observe({ type: 'resource' });
		return () => observer.disconnect();
	} catch {
		return () => {}; // Not supported: the line counts as slow.
	}
}

/**
 * Makes an account. When the answer to a first try got lost, the account may be there already, and
 * asking for it once more would say "already taken" to the person it belongs to. So the next try
 * with the same name first signs in.
 */
export function accountMaker(ask: { register: () => Promise<AuthResponse>; login: () => Promise<AuthResponse> }, lost: { name: string | null }, name: string): Promise<AuthResponse> {
	const make = () => ask.register().then(
		(account) => { lost.name = null; return account; },
		(error) => { lost.name = noAnswer(error) ? name : null; throw error; }
	);
	if (lost.name !== name) return make();
	return ask.login().then(
		(account) => { lost.name = null; return account; },
		// Signing in was refused: the first try did not get through after all. "Too many tries" or "busy"
		// says nothing about that, and the person has to hear it.
		(error) => { if (noAnswer(error) || [408, 429].includes(error?.status) || error?.status >= 500) throw error; return make(); }
	);
}

/** The name of `accountMaker`'s lost answer, kept for this tab: on a weak signal people load the page again. */
export function lostAccountOfThisTab(): { name: string | null } {
	const KEY = 'wabi_account_without_answer';
	return {
		get name() { try { return sessionStorage.getItem(KEY); } catch { return null; } },
		set name(name) { try { if (name) sessionStorage.setItem(KEY, name); else sessionStorage.removeItem(KEY); } catch { /* then only until the next press */ } }
	};
}
