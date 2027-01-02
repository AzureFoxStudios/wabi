/**
 * What a place says to somebody who holds a link. The page they open waits for every byte of this on one bar
 * of signal, so it stands apart from the owner's list and names no words (scripts/check-first-visit.mjs).
 */

export type InvitationState = 'waiting' | 'used' | 'ran_out' | 'taken_back';

export const seconds = (value: unknown): number | null => (typeof value === 'number' && value > 0 ? value * 1000 : null);

/** What the server says to somebody who holds the link. */
export interface Standing { state: InvitationState | 'closed' | 'unknown'; ranOutAt?: number }

/** Null: nobody said so, or the server is an older one. Then the page goes on, and joining says what is wrong. */
export async function askAboutInvitation(server: string, token: string, request: (url: string, options: RequestInit) => Promise<Response> = fetch): Promise<Standing | null> {
	try {
		const response = await request(`${server}/api/invites/look`, {
			method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
			credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(20_000)
		});
		if (!response.ok) return null;
		const said = await response.json() as { state?: unknown; ranOutAt?: unknown };
		const state = (['waiting', 'used', 'ran_out', 'taken_back', 'closed', 'unknown'] as const).find((one) => one === said.state);
		return state ? { state, ranOutAt: seconds(said.ranOutAt) ?? undefined } : null;
	} catch { return null; }
}
