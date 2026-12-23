import { getApiBaseFor } from './utils';

/** The owner's way out of a damaged file: the server keeps a copy and begins a new one. `stepupToken`
 *  proves the password was typed just now. Throws with the status; the server's words are not for the screen. */
export async function startFileAgain(server: string, token: string, stepupToken: string, file: string): Promise<void> {
	const response = await fetch(`${getApiBaseFor(server)}/api/admin/server-rules/start-again`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${token}`, 'X-Stepup-Token': stepupToken, 'Content-Type': 'application/json' },
		credentials: 'include',
		body: JSON.stringify({ file }),
		signal: AbortSignal.timeout(15000)
	});
	// 409: it can be read again, so somebody else repaired it meanwhile.
	if (!response.ok && response.status !== 409) throw Object.assign(new Error(`start again: ${response.status}`), { status: response.status });
}
