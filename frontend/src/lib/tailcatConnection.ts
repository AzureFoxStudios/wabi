/** Desktop Tailcat's loopback proxy is a temporary address, not a server identity. */
import { closedToOthers } from './tunnelDoor';
import { carryPresence } from './presenceChoice';
import { getConfiguredServerRememberPreference, getConfiguredServerUrl, normalizeServerUrl, setConfiguredServerUrl } from './serverUrl';

const PREVIOUS_URL_KEY = 'wabi.tailcat.prevServerUrl';
const PREVIOUS_REMEMBER_KEY = 'wabi.tailcat.prevServerRemember';
const PROXY_URL_KEY = 'wabi.tailcat.proxyUrl';

function proxyPort(url: string): number | null {
	try {
		const parsed = new URL(url);
		const port = Number(parsed.port);
		return parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1' &&
			parsed.pathname === '/' && !parsed.search && !parsed.hash &&
			Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
	} catch {
		return null;
	}
}

export function rememberTailcatConnection(previousUrl: string, proxyUrl: string): void {
	const previous = normalizeServerUrl(previousUrl);
	const proxy = normalizeServerUrl(proxyUrl);
	if (!previous || !proxy || previous === proxy || proxyPort(proxy) === null) {
		throw new Error('Invalid private tunnel connection');
	}
	try {
		localStorage.setItem(PREVIOUS_URL_KEY, previous);
		localStorage.setItem(PREVIOUS_REMEMBER_KEY, String(getConfiguredServerRememberPreference()));
		localStorage.setItem(PROXY_URL_KEY, proxy);
	} catch {
		clearTailcatConnection();
		throw new Error('Could not save the previous server address');
	}
}

export function clearTailcatConnection(): void {
	try {
		localStorage.removeItem(PREVIOUS_URL_KEY);
		localStorage.removeItem(PREVIOUS_REMEMBER_KEY);
		localStorage.removeItem(PROXY_URL_KEY);
	} catch {
		// Storage is best effort during shutdown.
	}
}

export function isCurrentTailcatProxy(): boolean {
	try {
		const proxy = localStorage.getItem(PROXY_URL_KEY);
		return !!proxy && proxyPort(proxy) !== null && getConfiguredServerUrl() === proxy;
	} catch {
		return false;
	}
}

/** This window goes through the tunnel to a place that is reached this way only: there is no usual address to go back to. */
export function isPlaceOfItsOwn(tunnel: { connected: boolean; proxyPort: number | null } | null): boolean {
	return tunnel?.connected === true && getConfiguredServerUrl() === `http://127.0.0.1:${tunnel.proxyPort}` && !isCurrentTailcatProxy();
}

/** The tunnel somebody opened under Settings, so "Disconnect" leads back to the address before it. */
export function hasWayBack(tunnel: { connected: boolean; proxyPort: number | null } | null): boolean {
	try {
		return tunnel?.connected === true && !!localStorage.getItem(PREVIOUS_URL_KEY) && localStorage.getItem(PROXY_URL_KEY) === `http://127.0.0.1:${tunnel.proxyPort}`;
	} catch {
		return false;
	}
}

/** One is this app's tunnel and the other the address used before it: the same community. */
export function areTunnelAndUsualAddress(one: string, other: string): boolean {
	try {
		const [proxy, previous] = [localStorage.getItem(PROXY_URL_KEY), localStorage.getItem(PREVIOUS_URL_KEY)];
		return !!proxy && !!previous && ((one === proxy && other === previous) || (one === previous && other === proxy));
	} catch {
		return false;
	}
}

/** Whether a server chosen now is one to start on. Private access turns that off, but only for its own short-lived address. */
export function rememberNextServer(): boolean {
	try {
		if (isCurrentTailcatProxy()) return localStorage.getItem(PREVIOUS_REMEMBER_KEY) === 'true';
	} catch {
		// Then what is set for the app counts.
	}
	return getConfiguredServerRememberPreference();
}

/**
 * The address to hand to the browser. While the tunnel is closed to other programs
 * a page of this community is there at the address used before connecting.
 */
export function addressForBrowser(url: string): string {
	if (!closedToOthers(url)) return url;
	try {
		const [previous, proxy] = [localStorage.getItem(PREVIOUS_URL_KEY), localStorage.getItem(PROXY_URL_KEY)];
		return previous && proxy && url.startsWith(proxy) ? previous.replace(/\/$/, '') + url.slice(proxy.length) : url;
	} catch {
		return url;
	}
}

export function restoreTailcatConnection(): boolean {
	try {
		const previous = normalizeServerUrl(localStorage.getItem(PREVIOUS_URL_KEY) || '');
		if (!previous) return false;
		const proxy = localStorage.getItem(PROXY_URL_KEY);
		const configured = getConfiguredServerUrl();
		const remember = localStorage.getItem(PREVIOUS_REMEMBER_KEY) === 'true';
		if (proxy && configured && configured !== proxy) {
			// The member selected another server while the tunnel was running. It is the one to start on now.
			if (remember && !getConfiguredServerRememberPreference()) setConfiguredServerUrl(configured, true);
			clearTailcatConnection();
			return true;
		}
		if (proxy) carryPresence(proxy, previous);
		setConfiguredServerUrl(previous, remember);
		clearTailcatConnection();
		return true;
	} catch {
		return false;
	}
}

/** Return to the saved address only when this app's own proxy disappeared. */
export async function recoverStoppedTailcatConnection(
	status: () => Promise<{ connected: boolean; proxyPort: number | null }>
): Promise<boolean> {
	let proxy: string | null;
	try {
		proxy = localStorage.getItem(PROXY_URL_KEY);
	} catch {
		return false;
	}
	if (!proxy || proxyPort(proxy) === null) return false;
	const configured = getConfiguredServerUrl();
	if (configured && configured !== proxy) return false;
	try {
		const tunnel = await status();
		if (tunnel.connected && tunnel.proxyPort === proxyPort(proxy)) {
			if (configured) return false;
			setConfiguredServerUrl(proxy, false);
			return true;
		}
	} catch {
		// An unavailable native command is not proof that the tunnel stopped.
		return false;
	}
	return restoreTailcatConnection();
}
