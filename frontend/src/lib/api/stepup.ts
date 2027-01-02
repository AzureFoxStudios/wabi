import { passwordWaitText } from '../passwordWait';
import { ApiRequestSessionChangedError } from '../apiRequest';
import { isKeyOfAnotherServer } from '../authSession';

/**
 * Re-prove the signed-in account's password and receive a short-lived step-up
 * token for the `X-Stepup-Token` header. Uses plain `fetch`: a wrong password
 * answers 401, which must not trigger the session-refresh retry path.
 */
export async function requestStepupToken(server: string, accessToken: string, password: string): Promise<string> {
	if (isKeyOfAnotherServer(accessToken, server)) throw new ApiRequestSessionChangedError();
	const response = await fetch(`${server}/api/auth/stepup`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({ password }),
		signal: AbortSignal.timeout(10000)
	});
	if (!response.ok) {
		let message = `Request failed (${response.status})`;
		let passwordWait = false;
		try {
			const body = await response.json() as { error?: unknown; message?: unknown };
			if (typeof body.error === 'string') message = body.error;
			else if (typeof body.message === 'string') message = body.message;
			const wait = passwordWaitText(response.status, body);
			if (wait) { message = wait; passwordWait = true; }
		} catch {
			// Use the status when the server did not send JSON.
		}
		// The status lets callers tell a refused password from a lost connection, and
		// `passwordWait` marks a message that is the sentence to show (passwordWait.ts).
		throw Object.assign(new Error(message), { status: response.status, stage: 'stepup', passwordWait });
	}
	const proof = await response.json() as { stepupToken?: unknown };
	if (typeof proof.stepupToken !== 'string' || !proof.stepupToken) {
		throw new Error('The server did not return a step-up token');
	}
	return proof.stepupToken;
}
