import { homePath, pageAt } from './place';
import { schemeFor } from './serverUrl';

/**
 * Where to go with what somebody typed on the opening page: an invitation, an address, or only the last
 * word of a place here (`test`). Null when it is none of them, `here` when it is the opening page itself.
 */
export function readDestination(typed: string): string | 'here' | null {
	const given = typed.trim();
	if (homePath() !== '/' && given.toLowerCase().replace(/^\/|\/$/g, '') === homePath().slice(1)) return homePath();
	if (!/[.:]/.test(given) && given !== 'localhost') return null;
	try {
		const url = new URL(/^https?:\/\//i.test(given) ? given : `${schemeFor(given)}://${given}`);
		if (url.username || url.password) return null;
		return url.origin === window.location.origin && pageAt(url) === '/opening' ? 'here' : url.href;
	} catch {
		return null;
	}
}
