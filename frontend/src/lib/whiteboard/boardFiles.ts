import { getAuthToken, getGuestSessionId } from '$lib/authSession';
import { getServerUrl } from '$lib/serverUrl';
import { fetchUpload } from '../fileLinks/fetchSigned';

/** The sign-in of this person on this server. */
export function signIn(): Record<string, string> {
	const token = getAuthToken(), sessionId = token ? null : getGuestSessionId();
	if (token) return { Authorization: `Bearer ${token}` };
	return sessionId ? { 'X-Session-Id': sessionId } : {};
}

/**
 * The whole address of a board's file on this server, with the headers for the request. Null for any
 * other address: a board's files come from its own server.
 */
export function boardFile(address: string): { url: string; headers: Record<string, string> } | null {
	try {
		const server = getServerUrl(), url = new URL(address, server);
		return /^https?:$/.test(url.protocol) && url.origin === new URL(server).origin ? { url: url.href, headers: signIn() } : null;
	} catch {
		return null;
	}
}

/** What it is by its first bytes. A name or a type can say anything, and the server goes by the name. */
const KINDS: [kind: string, type: string, is: (start: string) => boolean][] = [
	['png', 'image/png', (start) => start.startsWith('\x89PNG')],
	['jpg', 'image/jpeg', (start) => start.startsWith('\xff\xd8\xff')],
	['gif', 'image/gif', (start) => start.startsWith('GIF8')],
	['webp', 'image/webp', (start) => start.startsWith('RIFF') && start.startsWith('WEBP', 8)],
	['avif', 'image/avif', (start) => /^.{4}ftypavi[fs]/s.test(start)],
	['heic', 'image/heic', (start) => /^.{4}ftyp(hei[cxms]|hev[cx]|mif1|msf1)/s.test(start)],
	['bmp', 'image/bmp', (start) => /^BM.{4}\0{4}/s.test(start)],
	['tiff', 'image/tiff', (start) => start.startsWith('II*\0') || start.startsWith('MM\0*')],
	['jxl', 'image/jxl', (start) => start.startsWith('\xff\x0a') || start.startsWith('\0\0\0\x0cJXL ')],
	['ico', 'image/x-icon', (start) => start.startsWith('\0\0\x01\0')]
];

/** As a file with the ending and the type of what it is. Null: it is no picture. */
export async function asPicture(data: Blob): Promise<File | null> {
	const start = String.fromCharCode(...new Uint8Array(await data.slice(0, 32).arrayBuffer())), found = KINDS.find(([, , is]) => is(start));
	if (found) return new File([data], `picture.${found[0]}`, { type: found[1] });
	const words = await data.slice(0, 200_000).text();
	return /^\s*</.test(words) && /<svg[\s>/]/.test(words) && !/<(!doctype )?html/i.test(words) ? new File([data], 'picture.svg', { type: 'image/svg+xml' }) : null;
}

/** Whether this is a file of this board. */
export function isFileOf(board: string, address: string): boolean {
	const file = boardFile(address), [, of] = /\/api\/whiteboard\/boards\/([^/]+)\/files\/[^/]+$/.exec(file ? new URL(file.url).pathname : '') ?? [];
	return of === encodeURIComponent(board);
}

/**
 * A picture of this server, to put it on another board or into a file. The address can come from anybody, and it is
 * fetched with the sign-in of this person: so nothing but an uploaded file is asked for, and nothing but a picture is
 * passed on.
 */
export async function fetchPicture(address: string): Promise<File | null> {
	const file = boardFile(address);
	if (!file) return null;
	const server = new URL(getServerUrl()).pathname.replace(/\/$/, ''), { pathname } = new URL(file.url);
	if (!pathname.startsWith(server) || !/^\/(api\/whiteboard\/boards\/[^/]+\/files|uploads)\/[^/]+$/.test(pathname.slice(server.length))) return null;
	const answer = await fetchUpload(file.url, { headers: file.headers });
	return answer.ok ? asPicture(await answer.blob()) : null;
}
