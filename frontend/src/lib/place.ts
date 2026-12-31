import { schemeFor } from './serverUrl';

/**
 * The address of a server's community. Mostly `/`. An owner can give it one of its own
 * (`WABI_COMMUNITY_PATH=test`): then it opens at `/test`, and `/` is the opening page, which belongs to
 * no server in particular (routes/opening).
 *
 * Only the page has another address. The API, uploads, invitations and copied links stay where they
 * were, and so does everything this browser keeps: sign-ins, keys, drafts.
 */
declare global {
	interface Window {
		/** `/test`, stamped into the page by the server. Null or missing: the community is at `/`. */
		__WABI_PLACE__?: string | null;
		/** `/` for the community, `/opening` for the opening page, undefined for what the address says itself (src/app.html). */
		__wabiPageAt?: (address: Pick<URL, 'pathname' | 'search' | 'hash'>) => '/' | '/opening' | undefined;
	}
}

const placePath = (): string | null => globalThis.window?.__WABI_PLACE__ || null;

/** Where the community itself opens. */
export const homePath = (): string => placePath() ?? '/';

export const pageAt = (address: Pick<URL, 'pathname' | 'search' | 'hash'>) => globalThis.window?.__wabiPageAt?.(address);

export const isOpeningPage = (): boolean => pageAt(window.location) === '/opening';

/** Two addresses of the community itself: links from before it had a place of its own begin with `/`. */
export const sameAddress = (one: string, other: string): boolean =>
	one === other || [one, other].every((path) => path === '/' || path === homePath());

/**
 * The community was opened at `/`, by the installed app, an invitation or an old link. Its own address
 * goes into the bar, so that loading it again leads back to it.
 */
export function showPlaceInAddress(): void {
	const { pathname, search, hash } = window.location;
	if (pathname === '/' && homePath() !== '/') window.history.replaceState(window.history.state, '', homePath() + search + hash);
}

/**
 * Where to go with what somebody typed on the opening page: an invitation, an address, or only the last
 * word of a place here (`test`). Null when it is none of them, `here` when it is the opening page itself.
 */
export function readDestination(typed: string): string | 'here' | null {
	const given = typed.trim();
	if (placePath() && given.toLowerCase().replace(/^\/|\/$/g, '') === homePath().slice(1)) return homePath();
	if (!/[.:]/.test(given) && given !== 'localhost') return null;
	try {
		const url = new URL(/^https?:\/\//i.test(given) ? given : `${schemeFor(given)}://${given}`);
		if (url.username || url.password) return null;
		return url.origin === window.location.origin && pageAt(url) === '/opening' ? 'here' : url.href;
	} catch {
		return null;
	}
}
