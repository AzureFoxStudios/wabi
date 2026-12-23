/**
 * The owner's recovery codes: five one-time codes that let the owner back in after losing the
 * password. `RecoveryCodesPanel.svelte` makes them, `OwnerRecovery.svelte` on the sign-in page
 * uses one. A code is never kept by the app and never put into a message or a log.
 */
import { keepDeviceProof } from './deviceProof';

export type Place = { server: string; token: string; fetch?: typeof fetch };

const fields = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? (value as Record<string, unknown>) : {});

/** How many codes are unused. `old`: this server cannot tell. */
export type CodesLeft = { view: 'ready'; unused: number; /** Codes of a former owner that still work. */ former: number } | { view: 'old' | 'error' };

export async function countRecoveryCodes(place: Place): Promise<CodesLeft> {
	try {
		const response = await (place.fetch ?? fetch)(`${place.server}/api/admin/recovery-codes`, { headers: { Authorization: `Bearer ${place.token}` } });
		if (response.status === 404 || response.status === 405) return { view: 'old' };
		const { unused, heldByFormerOwners } = fields(await response.json().catch(() => null));
		return response.ok && typeof unused === 'number' ? { view: 'ready', unused, former: typeof heldByFormerOwners === 'number' ? heldByFormerOwners : 0 } : { view: 'error' };
	} catch {
		return { view: 'error' };
	}
}

/**
 * Accounts (server and number) whose new codes were on their way or on the screen when the page went
 * away. The old codes have ended then and nobody may have the new ones, so the next visit says so.
 * Only until the app is closed, and without any code.
 */
const maybeUnseen = new Set<string>();
export const codesMaybeUnseen = (realm: string): boolean => maybeUnseen.has(realm);
export function noteCodesUnseen(realm: string, unseen: boolean): void {
	if (unseen) maybeUnseen.add(realm); else maybeUnseen.delete(realm);
}

/** `text` is a key of the language files. */
export type MadeCodes = { outcome: 'done'; codes: string[] } | { outcome: 'password' | 'failed'; text: string; reason?: string };

export async function makeRecoveryCodes(place: Place, password: string, stepup: (server: string, token: string, password: string) => Promise<string>): Promise<MadeCodes> {
	let proof: string;
	try {
		proof = await stepup(place.server, place.token, password);
	} catch (error) {
		const failure = fields(error);
		if (failure.passwordWait === true && error instanceof Error) return { outcome: 'password', text: 'recovery_codes.refused', reason: error.message };
		return failure.status === 401 && error instanceof Error && /invalid password/i.test(error.message)
			? { outcome: 'password', text: 'recovery_codes.password_wrong' }
			: { outcome: 'failed', text: 'recovery_codes.not_sent' };
	}
	try {
		const response = await (place.fetch ?? fetch)(`${place.server}/api/admin/recovery-codes`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${place.token}`, 'Content-Type': 'application/json', 'X-Stepup-Token': proof },
			body: '{}'
		});
		const body = fields(await response.json().catch(() => null));
		const codes = body.codes;
		if (response.ok && Array.isArray(codes) && codes.length && codes.every((code) => typeof code === 'string' && code)) return { outcome: 'done', codes };
		if (!response.ok && response.status < 500 && typeof body.error === 'string') return { outcome: 'failed', text: 'recovery_codes.refused', reason: body.error };
	} catch { /* Sent; nobody knows what became of it. */ }
	return { outcome: 'failed', text: 'recovery_codes.unsure' };
}

/** Groups of four, easier to copy from paper. The server takes a code with or without the dashes. */
export const inGroups = (code: string): string => code.match(/.{1,4}/g)?.join('-') ?? code;

export type UsedCode = { outcome: 'done'; username: string } | { outcome: 'wrong' | 'password' | 'old' | 'unsure' };

/** Use one code and choose a new password. The code alone tells the server which account it is for. */
export async function useRecoveryCode(server: string, code: string, newPassword: string, send: typeof fetch = fetch): Promise<UsedCode> {
	try {
		const response = await send(`${server}/api/auth/recover`, {
			method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, newPassword })
		});
		const body = fields(await response.json().catch(() => null));
		if (response.ok && body.passwordChanged === true && typeof body.username === 'string') {
			keepDeviceProof(body, server);
			return { outcome: 'done', username: body.username };
		}
		if (response.status === 401) return { outcome: 'wrong' };
		if (response.status === 400) return { outcome: 'password' };
		// A server from before this page asks for the account number and cannot change the password.
		if (response.status === 404 || response.status === 422) return { outcome: 'old' };
	} catch { /* No answer: the code may have been used all the same. */ }
	return { outcome: 'unsure' };
}
