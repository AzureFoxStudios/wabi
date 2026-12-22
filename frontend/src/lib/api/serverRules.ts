import { getApiBaseFor } from './utils';

export type ServerRulesAnswer = { status: number; payload: unknown };

/** Reads the rules of the server it is given, never of the one selected meanwhile. An answer that is
 *  not JSON has `payload: undefined`: an older server sends its web page for an address it does not know. */
export async function fetchServerRules(server: string, token: string, signal: AbortSignal): Promise<ServerRulesAnswer> {
	const response = await fetch(`${getApiBaseFor(server)}/api/admin/server-rules`, {
		headers: { Authorization: `Bearer ${token}` },
		credentials: 'include',
		signal
	});
	const isJson = /\bjson\b/i.test(response.headers.get('content-type') ?? '');
	return { status: response.status, payload: isJson ? await response.json() : undefined };
}
