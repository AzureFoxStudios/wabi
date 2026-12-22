import { get } from 'svelte/store';
import { _ } from './i18n';

/**
 * The sentence for "too many wrong passwords": how long to wait, in the reader's language.
 * Null for any other refusal. The server answers 429 with `type: "TooManyAttempts"` and
 * `retryAfter` in seconds; its general request limit is also a 429 but is not about passwords.
 * `PasswordChecksBusy` is no mistake of this person: the server has too many passwords to check.
 */
export function passwordWaitText(status: number, body: unknown): string | null {
	const { type, retryAfter, error } = (body ?? {}) as { type?: unknown; retryAfter?: unknown; error?: unknown };
	const busy = type === 'PasswordChecksBusy';
	if (status !== 429 || !(busy || type === 'TooManyAttempts')) return null;
	const seconds = typeof retryAfter === 'number' && retryAfter > 0 ? Math.ceil(retryAfter) : 30;
	try {
		const t = get(_);
		if (busy) return t('password_wait.busy');
		if (seconds < 5) return t('password_wait.moment');
		return seconds > 90
			? t('password_wait.minutes', { values: { count: Math.ceil(seconds / 60) } })
			: t('password_wait.seconds', { values: { count: seconds } });
	} catch {
		// The language is not set up yet: the server's own English sentence says the same.
		return typeof error === 'string' ? error : 'Too many wrong passwords were tried here. Wait a little, then try again.';
	}
}

/** The sentence a failed request carries when it was that wait, ready to show; else null. */
export function passwordWaitOf(failure: unknown): string | null {
	return failure instanceof Error && (failure as { passwordWait?: unknown }).passwordWait === true ? failure.message : null;
}
