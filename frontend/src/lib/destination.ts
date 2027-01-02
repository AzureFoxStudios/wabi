import { homePath, pageAt } from './place';
import { hasForeignScheme, schemeFor } from './serverUrl';

/**
 * Where to go with what somebody typed on the opening page: an invitation, an address, or only the last
 * word of a place here (`test`). Null when it is none of them, `here` when it is the opening page itself.
 */
export function readDestination(typed: string): string | 'here' | null {
	const given = typed.trim();
	if (homePath() !== '/' && given.toLowerCase().replace(/^\/|\/$/g, '') === homePath().slice(1)) return homePath();
	if (hasForeignScheme(given)) return null;
	if (!/[.:]/.test(given) && given !== 'localhost') return null;
	try {
		const url = new URL(/^https?:\/\//i.test(given) ? given : `${schemeFor(given)}://${given}`);
		if (url.username || url.password) return null;
		// An old link into the community that begins at "/" (a message link): the opening page has no
		// messages to open, and changing only the fragment would not load the app. The community's own
		// address does.
		if (url.origin === window.location.origin && url.pathname === '/' && homePath() !== '/' && (url.search || url.hash)) {
			url.pathname = homePath();
		}
		return url.origin === window.location.origin && pageAt(url) === '/opening' ? 'here' : url.href;
	} catch {
		return null;
	}
}
