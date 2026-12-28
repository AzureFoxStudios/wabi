/**
 * Signed file links: the rules, without a page or a network.
 *
 * A server can ask for a sign-in or a signed link before it hands out a file at
 * `/uploads/<name>`. A signed link is a key: it opens the file for whoever holds
 * it until it runs out. So it lives in memory only. What is stored, sent, used as
 * a key or copied is always the plain address (`plainUploadUrl`).
 */

/**
 * What the browser is given while a link is on its way: an empty picture that
 * carries the real address behind the `#`. Without it every file would be asked
 * for twice, once for nothing, and a room full of pictures would reach the
 * server's limit of requests. `uploadKeeper` puts the link in its place.
 */
const WAITING = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==#';

export const waitingUrl = (url: string): string => WAITING + url;
export const isWaiting = (url: string): boolean => url.startsWith(WAITING);
/** The file address behind a waiting one; every other address as it is. */
export const realUrl = (url: string): string => (isWaiting(url) ? url.slice(WAITING.length) : url);

/** The most names one request may carry. */
export const MAX_NAMES = 200;

/** The stored name behind `/uploads/<name>`, or null. The server has the same rule. */
export function uploadNameOf(path: string | null | undefined): string | null {
	const match = /^\/uploads\/([^/?#]+)(?:[?#]|$)/.exec(path ?? '');
	if (!match) return null;
	let name = match[1];
	try { name = decodeURIComponent(name); } catch { /* A bare % is part of the name. */ }
	// eslint-disable-next-line no-control-regex
	if (name.includes('..') || /[/\\?#\u0000-\u001f\u007f]/.test(name)) return null;
	return new TextEncoder().encode(name).length <= 255 ? name : null;
}

/**
 * What stands behind the address of a photo to get its small copy, always at the very end (the server
 * has the same rule, `small_copies.rs`). It names no other file: links, renewing and removing go by the
 * photo, and `plainUploadUrl` gives the photo.
 */
const SMALL = /[?&]size=small$/;

export const isSmallUrl = (url: string): boolean => SMALL.test(url);
export const photoUrl = (url: string): string => url.replace(SMALL, '');

/** The address of the small copy, for a file of a Wabi server; every other address as it is. */
export function smallUrl(address: string): string {
	const url = realUrl(address);
	if (isSmallUrl(url) || /^(data|blob):/i.test(url) || !/(^|\/)uploads\/[^/?#]+(\?[^#]*)?$/.test(url)) return address;
	const small = `${url}${url.includes('?') ? '&' : '?'}size=small`;
	return isWaiting(address) ? waitingUrl(small) : small;
}

/** An address without its signed part and without the mark; every other address as it is. */
export function plainUploadUrl(address: string): string {
	const url = photoUrl(realUrl(address));
	const at = url.indexOf('?');
	if (at < 0 || !/(^|\/)uploads\/[^/?#]+$/.test(url.slice(0, at))) return url;
	const query = url.slice(at + 1).split('#')[0];
	const parts = query.split('&');
	// With something added to a link, the rest of it is still a key. A query of
	// another kind belongs to somebody else.
	const link = query === 'lk=0' || (parts.includes('lk=1') && parts.some((part) => part.startsWith('ls=')));
	return link ? url.slice(0, at) : url;
}

/** Take the signed part off every file address in a text somebody is about to send. */
export function plainUploadText(text: string): string {
	return text.includes('/uploads/') ? text.replace(/[^\s"'<>()[\]]*\/uploads\/[^\s"'<>()[\]]+/g, plainUploadUrl) : text;
}

/** `lk=0` tells the server that an updated app asks, so it is not counted as an old one. */
export function markedPlainPath(name: string): string {
	return `/uploads/${encodeURIComponent(name)}?lk=0`;
}

/** The end of a signed address by the server's clock (unix seconds), or null. */
export function linkEnd(url: string): number | null {
	const match = /[?&]le=(\d+)(?:&|$)/.exec(url);
	return match && /[?&]lk=1(?:&|$)/.test(url) ? Number(match[1]) : null;
}

export type LinkEntry = {
	/** `/uploads/<name>?lk=1&…` */
	path: string;
	/** By this device's clock, in milliseconds. */
	expiresAt: number;
};

/** Due for a new link. Every app adds its own bit of time, so not all ask in the same second. */
export function needsRenewal(entry: LinkEntry, now: number, renewBeforeSeconds: number, jitter: number): boolean {
	const spread = Math.min(Math.max(jitter, 0), 0.499);
	return entry.expiresAt - now <= renewBeforeSeconds * 1000 * (1 + spread);
}

export function batchNames(names: Iterable<string>, size = MAX_NAMES): string[][] {
	const all = [...new Set(names)];
	const batches: string[][] = [];
	for (let at = 0; at < all.length; at += size) batches.push(all.slice(at, at + size));
	return batches;
}

/**
 * How a server treats files:
 * - `unknown`: not asked yet;
 * - `open`: a plain address works, so nothing is signed;
 * - `signed`: a file needs a link;
 * - `old`: a server from before links. Plain addresses, without the mark.
 */
export type LinkMode = 'unknown' | 'open' | 'signed' | 'old';

export type SignAnswer =
	| { kind: 'old' }
	| { kind: 'refresh' }
	| { kind: 'failed' }
	| {
			kind: 'links';
			mode: 'open' | 'signed';
			linkSeconds: number;
			renewBeforeSeconds: number;
			links: Map<string, LinkEntry>;
	  };

/** What a server's answer to `POST /api/upload/links` means. */
export function interpretSignResponse(status: number, body: unknown, now: number): SignAnswer {
	if (status === 404 || status === 405) return { kind: 'old' };
	if (status === 401) return { kind: 'refresh' };
	const answer = body as Record<string, unknown> | null;
	if (status !== 200 || !answer || typeof answer !== 'object') return { kind: 'failed' };
	if (answer.needsRefresh === true) return { kind: 'refresh' };
	const links = new Map<string, LinkEntry>();
	for (const [name, link] of Object.entries((answer.links ?? {}) as Record<string, { url?: unknown; secondsLeft?: unknown }>)) {
		// Only this file's own address, and never one that points somewhere else.
		if (typeof link?.url !== 'string' || uploadNameOf(link.url) !== name || typeof link.secondsLeft !== 'number') continue;
		links.set(name, { path: link.url, expiresAt: now + link.secondsLeft * 1000 });
	}
	const seconds = (value: unknown) => (typeof value === 'number' && value > 0 ? value : 0);
	return {
		kind: 'links',
		mode: answer.plainLinksWork === false ? 'signed' : 'open',
		linkSeconds: seconds(answer.linkSeconds),
		renewBeforeSeconds: seconds(answer.renewBeforeSeconds),
		links
	};
}

/** Forget links that last longer than the server now allows: it refuses them. */
export function dropLongerThan(links: Map<string, LinkEntry>, now: number, linkSeconds: number): void {
	for (const [name, entry] of links) if (entry.expiresAt - now > linkSeconds * 1000) links.delete(name);
}
