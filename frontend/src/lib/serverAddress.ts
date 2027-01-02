/**
 * Addresses of servers as people type them, before the app itself is loaded. A server may give its
 * community a place of its own (`WABI_COMMUNITY_PATH=test`): the community opens at `/test`, and `/`
 * is the opening page (`routes/(app)/opening`). What a browser shows for it then is an address such as
 * `https://host/test`; the server is what comes before it. Only the server's own answer decides that:
 * an ordinary path and a reverse-proxy prefix stay as typed. Small on purpose: the invitation,
 * hosting, sign-in and opening pages use it.
 */

export type Ask = (url: string, options?: RequestInit) => Promise<Response>;

/** `/Test/` and `/test` name the same place. */
const samePlace = (path: string): string => path.trim().toLowerCase().replace(/\/+$/, '') || '/';

/**
 * A scheme other than http or https: `ftp://files.example.org` names no server of ours, and must not
 * be read as a host called `ftp`. `localhost:3001` is a host and a port, not a scheme.
 */
export function hasForeignScheme(value: string): boolean {
	const match = /^([a-z][a-z0-9+.-]*):(.*)$/i.exec(value.trim());
	if (!match) return false;
	const scheme = match[1].toLowerCase();
	if (scheme === 'http' || scheme === 'https') return false;
	return !/^\d+(?:[/?#]|$)/.test(match[2]);
}

/**
 * The community's own address as the server at `server` advertises it: `/test`, null where the
 * community is at `/`, or undefined when no Wabi server answered.
 */
export async function communityPathAt(server: string, request: Ask = fetch): Promise<string | null | undefined> {
	try {
		const response = await request(`${server}/api/setup/status`, {
			credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(20_000)
		});
		if (!response.ok) return undefined;
		const status: unknown = await response.json().catch(() => null);
		if (!status || typeof status !== 'object' || typeof (status as { setupRequired?: unknown }).setupRequired !== 'boolean') return undefined;
		const path = (status as { communityPath?: unknown }).communityPath;
		if (typeof path !== 'string') return null;
		const word = samePlace(path);
		return /^\/[a-z0-9-]{1,32}$/.test(word) ? word : null;
	} catch {
		return undefined;
	}
}

/**
 * The server before a community address that a browser shows: `https://host/test` → `https://host`,
 * `https://host/prefix/test` → `https://host/prefix`, once the server there says that is its
 * community's address. Null when the last word is not its address (or the address is no URL);
 * `unreachable` when the server before it did not answer.
 */
export async function communityServerBefore(address: string, request: Ask = fetch): Promise<string | null | 'unreachable'> {
	let url: URL;
	try {
		url = new URL(address);
	} catch {
		return null;
	}
	if (url.username || url.password || url.search || url.hash) return null;
	const path = url.pathname.replace(/\/+$/, '');
	const match = /^(.*)\/([a-z0-9-]{1,32})$/i.exec(path);
	if (!match) return null;
	const word = match[2].toLowerCase();
	const server = url.origin + match[1].replace(/\/+$/, '');
	const advertised = await communityPathAt(server, request);
	if (advertised === undefined) return 'unreachable';
	return advertised === `/${word}` ? server : null;
}

/**
 * The server behind an address somebody typed for it. A word at the end is either the community's own
 * place (`https://host/test`: the server comes before it) or where a proxy puts Wabi (`https://host/wabi`:
 * it belongs to the address). Whoever answers decides, and both are asked at once. Null when nobody
 * answers: kept as typed, a community's place would be saved as a server that never lets anybody in.
 */
export async function serverMeantBy(address: string, request: Ask = fetch): Promise<string | null> {
	const itself = new URL(address).pathname === '/' ? null : communityPathAt(address, request);
	const before = await communityServerBefore(address, request);
	if (before !== 'unreachable') return before ?? address;
	return (await itself) === undefined ? null : address;
}
