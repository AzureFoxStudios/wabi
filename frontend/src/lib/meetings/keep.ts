/** What this device keeps of the meetings, for each server and account. Small on purpose: whatever starts first loads it, so that signing out always clears it. */
import { onAuthSessionCleared } from '$lib/authSession';
import { normalizeServerUrl } from '$lib/serverUrl';
import type { Meeting, Pressed } from './meeting';
import type { Given, Question } from './question';

export interface Kept {
	meetings: Meeting[];
	questions: Question[];
	pressed: Record<string, Pressed>;
	given: Record<string, Given>;
	told: string[];
	/** When this person usually can (hours.ts). */
	usual: string | null;
}
const PREFIX = 'wabi:meetings:';
const of = (server: string) => `${PREFIX}${normalizeServerUrl(server)}|`;
export const keptUnder = (server: string, account: number) => `${of(server)}${account}`;
export const isKeptOf = (key: string | null, server: string) => !!key?.startsWith(of(server));

export function readKept(key: string): Kept {
	let kept: Partial<Kept> | null = null;
	try { kept = JSON.parse(localStorage.getItem(key) ?? 'null'); } catch { /* Nothing that can be read. */ }
	const list = <T>(rows: T[] | undefined): T[] => (Array.isArray(rows) ? rows : []);
	return { meetings: list(kept?.meetings), questions: list(kept?.questions), pressed: kept?.pressed ?? {}, given: kept?.given ?? {}, told: list(kept?.told), usual: kept?.usual ?? null };
}
export function writeKept(key: string, kept: Kept): void {
	try { localStorage.setItem(key, JSON.stringify(kept)); } catch { /* A full or closed storage: it lasts as long as the page. */ }
}
export function dropKept(key: string): void {
	try { localStorage.removeItem(key); } catch { /* Nothing was kept. */ }
}

// Signed out: nothing stays behind for whoever uses this device next.
onAuthSessionCleared((server) => {
	try {
		for (const key of Object.keys(localStorage)) if (isKeptOf(key, server)) localStorage.removeItem(key);
	} catch { /* Nothing was kept. */ }
});
