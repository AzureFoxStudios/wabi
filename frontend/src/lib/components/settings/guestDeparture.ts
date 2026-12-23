/**
 * What happens to guests who are inside when an admin closes guest access: signed out now, or told
 * first and signed out after some minutes. The choice travels with the action that closes; the
 * server keeps no standing setting. Without a choice it signs guests out at once.
 */
export const GRACE_CHOICES = [5, 15, 30, 60] as const;
export type GraceMinutes = (typeof GRACE_CHOICES)[number];
export type GuestDeparture = { mode: 'sign_out_now' } | { mode: 'notice'; graceMinutes: GraceMinutes };

export const DEFAULT_DEPARTURE: GuestDeparture = { mode: 'sign_out_now' };

export function departureBody(choice: GuestDeparture): GuestDeparture {
	return choice.mode === 'notice' ? { mode: 'notice', graceMinutes: choice.graceMinutes } : { mode: 'sign_out_now' };
}

/**
 * What the server says this save did to the guests inside, as the text to show, or `null` when it
 * did nothing to them. The time is the server's: another notice may already have been running.
 */
export function departureOutcome(answer: unknown): { key: string; values?: { time: string } } | null {
	const { mode, signOutAt } = (answer && typeof answer === 'object' ? answer : {}) as { mode?: unknown; signOutAt?: unknown };
	if (mode === 'sign_out_now') return { key: 'ast.policy_saved_guests_out' };
	const at = mode === 'notice' && typeof signOutAt === 'string' ? new Date(signOutAt) : null;
	if (!at || Number.isNaN(at.getTime())) return null;
	return { key: 'ast.policy_saved_guests_notice', values: { time: at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) } };
}

export function departureQuery(choice: GuestDeparture): string {
	return `?guestDeparture=${choice.mode}${choice.mode === 'notice' ? `&graceMinutes=${choice.graceMinutes}` : ''}`;
}
