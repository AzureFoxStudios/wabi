/** What this device keeps of the meetings, for each server and account. Small on purpose: whatever starts first loads it, so that signing out always clears it. */
import { onAuthSessionCleared } from '$lib/authSession';
import { normalizeServerUrl } from '$lib/serverUrl';
import type { Meeting, Pressed } from './meeting';

export interface Kept { meetings: Meeting[]; pressed: Record<string, Pressed>; told: string[] }
const PREFIX = 'wabi:meetings:';
const of = (server: string) => `${PREFIX}${normalizeServerUrl(server)}|`;
export const keptUnder = (server: string, account: number) => `${of(server)}${account}`;
export const isKeptOf = (key: string | null, server: string) => !!key?.startsWith(of(server));

export function readKept(key: string): Kept {
	try {
		const kept = JSON.parse(localStorage.getItem(key) ?? 'null') as Partial<Kept> | null;
		return { meetings: Array.isArray(kept?.meetings) ? kept.meetings : [], pressed: kept?.pressed ?? {}, told: Array.isArray(kept?.told) ? kept.told : [] };
	} catch {
		return { meetings: [], pressed: {}, told: [] };
	}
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
