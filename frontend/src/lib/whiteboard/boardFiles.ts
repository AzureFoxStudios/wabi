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

/** Whether this is a file of this board, as the server writes it. It takes any other way to write one off a board. */
export function isFileOf(board: string, address: string): boolean {
	const file = boardFile(address), [, of] = /^\/api\/whiteboard\/boards\/([^/]+)\/files\/[^/]+$/.exec(address) ?? [];
	return !!file && new URL(file.url).pathname === address && of === encodeURIComponent(board);
}

/** What a data address holds. By hand: a page may not fetch those (Caddyfile.example). */
export function dataIn(address: string): Blob | null {
	const comma = address.indexOf(','), type = /^data:(image\/[\w.+-]+);base64$/.exec(address.slice(0, comma))?.[1];
	if (!type) return null;
	try {
		return new Blob([Uint8Array.from(atob(address.slice(comma + 1)), (sign) => sign.charCodeAt(0))], { type });
	} catch {
		return null;
	}
}

/** The server takes some requests a second and refuses the rest. A board with many photos needs more than one go. */
const BUSY_TRIES = 30;
export async function fetchBoardFile({ url, headers }: { url: string; headers: Record<string, string> }): Promise<Response> {
	for (let turn = 1; ; turn += 1) {
		const answer = await fetchUpload(url, { headers });
		if (answer.status !== 429 || turn === BUSY_TRIES) return answer;
		await new Promise((resolve) => setTimeout(resolve, 500 + Math.random() * 1500));
	}
}

/**
 * A picture of this server, or one that is in its address, to put it on another board or into a file. The address can come from anybody, and it is
 * fetched with the sign-in of this person: so nothing but an uploaded file is asked for, and nothing but a picture is
 * passed on.
 */
export async function fetchPicture(address: string): Promise<File | null> {
	const data = dataIn(address), file = boardFile(address);
	if (data) return asPicture(data);
	if (!file) return null;
	const server = new URL(getServerUrl()).pathname.replace(/\/$/, ''), { pathname } = new URL(file.url);
	if (!pathname.startsWith(server) || !/^\/(api\/whiteboard\/boards\/[^/]+\/files|uploads)\/[^/]+$/.test(pathname.slice(server.length))) return null;
	const answer = await fetchBoardFile(file);
	return answer.ok ? asPicture(await answer.blob()) : null;
}
