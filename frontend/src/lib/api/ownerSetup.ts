import { ensureFreshAccessToken } from './authRefresh';
import { getApiBaseFor } from './utils';
import { getAuthToken } from '../authSession';

/** Tells the server that its owner finished or skipped the first-time set-up. False when it was not noted.
 *  An older server knows no such thing (404): there it cannot open again either. */
export async function finishOwnerSetup(server: string): Promise<boolean> {
	try {
		await ensureFreshAccessToken(server);
		const token = getAuthToken(server);
		if (!token) return false;
		const response = await fetch(`${getApiBaseFor(server)}/api/server-center/owner-setup/done`, {
			method: 'POST', headers: { Authorization: `Bearer ${token}` }, credentials: 'include', keepalive: true,
			signal: AbortSignal.timeout(10_000)
		});
		return response.ok || response.status === 404 || response.status === 405;
	} catch {
		return false;
	}
}
