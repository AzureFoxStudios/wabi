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

export function departureQuery(choice: GuestDeparture): string {
	return `?guestDeparture=${choice.mode}${choice.mode === 'notice' ? `&graceMinutes=${choice.graceMinutes}` : ''}`;
}
