import { browser } from '$app/environment';
import { writable } from 'svelte/store';
import { brandConfig } from '$lib/branding';
import { communityServerBefore, hasForeignScheme, type Ask } from './serverAddress';

export { hasForeignScheme };

const PERSISTED_URL_KEY = 'wabi.serverUrl';
const PERSISTED_REMEMBER_KEY = 'wabi.serverUrlRemember';
const PERSISTED_URL_CACHED_AT_KEY = 'wabi.serverUrlCachedAt';
const SESSION_URL_KEY = 'wabi.serverUrlSession';
/** The server a copied link brought this tab to. Other tabs keep the one they are in. */
const TAB_URL_KEY = 'wabi.serverUrlOfTab';
const URL_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export const activeServerUrl = writable<string>(browser ? resolveServerUrlInternal().url : 'http://localhost:8080');

function isLocalHost(value: string): boolean {
	const normalized = value.toLowerCase();
	return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1' || normalized === 'tauri.localhost';
}

/**
 * How to reach an address that was typed without http:// or https://. A name on the internet has a
 * certificate. A bare IP address or a name of the own network cannot get one, and plain http is
 * how a LAN server is meant to be used. Whoever types the scheme decides themselves.
 */
export function schemeFor(typed: string): 'http' | 'https' {
	let host: string;
	try {
		host = new URL(`http://${typed}`).hostname;
	} catch {
		return 'https';
	}
	const isAddress = host.startsWith('[') || /^\d+(\.\d+){3}$/.test(host);
	return isAddress || !host.includes('.') || /\.(local|localhost|lan|internal|home\.arpa)$/.test(host) ? 'http' : 'https';
}

export function normalizeServerUrl(value: string): string | null {
	const trimmed = value.trim();
	if (!trimmed || hasForeignScheme(trimmed)) return null;

	const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `${schemeFor(trimmed)}://${trimmed}`;
	try {
		const parsed = new URL(withProtocol);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
		const normalizedPath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
		return `${parsed.origin}${normalizedPath}`;
	} catch {
		return null;
	}
}

export function getConfiguredServerUrl(): string | null {
	if (!browser) return null;
	try {
		const ofTab = sessionStorage.getItem(TAB_URL_KEY);
		if (ofTab) return ofTab;
		const remembered = localStorage.getItem(PERSISTED_REMEMBER_KEY) === 'true';
		if (remembered) {
			const cachedAt = parseInt(localStorage.getItem(PERSISTED_URL_CACHED_AT_KEY) || '0', 10);
			if (cachedAt > 0 && Date.now() - cachedAt > URL_CACHE_TTL_MS) {
				localStorage.removeItem(PERSISTED_URL_KEY);
				localStorage.removeItem(PERSISTED_URL_CACHED_AT_KEY);
			} else {
				const persisted = localStorage.getItem(PERSISTED_URL_KEY);
				if (persisted) return persisted;
			}
		}

		const sessionValue = sessionStorage.getItem(SESSION_URL_KEY);
		if (sessionValue) return sessionValue;
	} catch {
		// Storage is best effort; fallback to auto-resolved URL.
	}
	return null;
}

/**
 * The server was chosen for this window alone ("remember" off, private access): it is in this
 * window's sessionStorage, which a new desktop window does not get. A pop-up on the web does.
 */
export function serverIsThisWindowsOnly(): boolean {
	if (!browser) return false;
	try {
		if (sessionStorage.getItem(TAB_URL_KEY)) return true;
		const kept = localStorage.getItem(PERSISTED_REMEMBER_KEY) === 'true' && localStorage.getItem(PERSISTED_URL_KEY);
		return !kept && Boolean(sessionStorage.getItem(SESSION_URL_KEY));
	} catch {
		return false;
	}
}

export function getConfiguredServerRememberPreference(): boolean {
	if (!browser) return true;
	try {
		return localStorage.getItem(PERSISTED_REMEMBER_KEY) !== 'false';
	} catch {
		return true;
	}
}

export function setConfiguredServerUrl(value: string, remember: boolean): string {
	const normalized = normalizeServerUrl(value);
	if (!normalized) {
		throw new Error(`Enter a valid domain, for example ${brandConfig.domain} or https://staging.${brandConfig.domain}`);
	}

	if (browser) {
		sessionStorage.removeItem(TAB_URL_KEY);
		if (remember) {
			localStorage.setItem(PERSISTED_URL_KEY, normalized);
			localStorage.setItem(PERSISTED_REMEMBER_KEY, 'true');
			localStorage.setItem(PERSISTED_URL_CACHED_AT_KEY, Date.now().toString());
			sessionStorage.removeItem(SESSION_URL_KEY);
		} else {
			sessionStorage.setItem(SESSION_URL_KEY, normalized);
			localStorage.removeItem(PERSISTED_URL_KEY);
			localStorage.setItem(PERSISTED_REMEMBER_KEY, 'false');
		}
		activeServerUrl.set(normalized);
	}

	return normalized;
}

/**
 * A server address typed into a form. A server may show its community at an address of its own
 * (`/test`): what a browser shows for it then (`wabi.example.org/test`) names that server, not an
 * address under a path. Only the server's own answer takes the word off; a genuine reverse-proxy
 * prefix stays. When no server answers, the address is kept as typed and the sign-in shows why.
 */
export async function setConfiguredServerUrlFromEntry(value: string, remember: boolean, request: Ask = fetch): Promise<string> {
	const normalized = normalizeServerUrl(value);
	if (!normalized) {
		throw new Error(`Enter a valid domain, for example ${brandConfig.domain} or https://staging.${brandConfig.domain}`);
	}
	const before = await communityServerBefore(normalized, request);
	return setConfiguredServerUrl(before && before !== 'unreachable' ? before : normalized, remember);
}

/** Use a server in this tab until another one is chosen here, and leave what is remembered for all tabs alone. */
export function useServerInThisTab(url: string): void {
	const normalized = normalizeServerUrl(url);
	if (!browser || !normalized) return;
	sessionStorage.setItem(TAB_URL_KEY, normalized);
	activeServerUrl.set(normalized);
}

/** Choosing a place on this very server chooses this server for this tab too, even when another one is remembered. */
export function useServerForDestination(to: string): void {
	if (!browser) return;
	if (new URL(to, window.location.href).origin === window.location.origin) useServerInThisTab(window.location.origin);
}

/** The same community at another address: a tab that is on its own server for itself stays that way. */
export function moveToServerAddress(url: string): void {
	if (browser && sessionStorage.getItem(TAB_URL_KEY)) useServerInThisTab(url);
	else setConfiguredServerUrl(url, getConfiguredServerRememberPreference());
}

export function getServerUrl(): string {
	const result = resolveServerUrl();
	if (browser) {
		console.log(`[ServerUrl] Resolved: ${result.url} (source: ${result.source})`);
	}
	return result.url;
}

export function resolveServerUrl(): { url: string; source: string } {
	const result = resolveServerUrlInternal();
	if (browser) {
		activeServerUrl.set(result.url);
	}
	return result;
}

function resolveServerUrlInternal(): { url: string; source: string } {
	if (!browser) {
		return { url: 'http://localhost:3000', source: 'ssr_default' };
	}

	const { hostname, protocol } = window.location;
	const hasTauriBridge = isInTauri();

	const configured = getConfiguredServerUrl();
	if (configured) {
		// Discard stored URLs that are stale dev/test artifacts or www variants
		// of the current production host — both cause broken CORS/preflight.
		// Also discard same-host URLs whose protocol no longer matches the page
		// protocol (e.g. persisted http on a now-https production host).
		try {
			const configuredUrl = new URL(configured);
			const storedHost = configuredUrl.hostname;
			const isWwwVariant =
				storedHost === `www.${hostname}` || hostname === `www.${storedHost}`;
			const isSameHostProtocolMismatch =
				!hasTauriBridge && storedHost === hostname && configuredUrl.protocol !== protocol;
			if (
				(!hasTauriBridge && isLocalHost(storedHost) && !isLocalHost(hostname)) ||
				isWwwVariant ||
				isSameHostProtocolMismatch
			) {
				// Silently discard and fall through to origin detection
			} else {
				return { url: configured, source: 'user_configured' };
			}
		} catch {
			return { url: configured, source: 'user_configured' };
		}
	}
	return unchosenServer();
}

function isInTauri(): boolean {
	return typeof (window as any).__TAURI__ !== 'undefined' || typeof (window as any).__TAURI_INTERNALS__ !== 'undefined';
}

/** The server a tab opened from here starts on: the remembered one, not one chosen for this tab alone. */
export function serverOfNewTab(): string | null {
	if (!browser) return null;
	try {
		const kept = localStorage.getItem(PERSISTED_REMEMBER_KEY) === 'true' && normalizeServerUrl(localStorage.getItem(PERSISTED_URL_KEY));
		if (kept) return kept;
	} catch { /* then nothing is remembered */ }
	return unchosenServer().url;
}

/** The server whose own address this page was opened at. Null where the page is no server's (desktop app, dev server). */
export function serverOfPage(): string | null {
	return browser && unchosenServer().url === window.location.origin ? window.location.origin : null;
}

/** The server a page talks to while nobody chose one. */
function unchosenServer(): { url: string; source: string } {
	const { origin, hostname, port, protocol } = window.location;

	// 1. Explicit env override (baked at build time)
	const envUrl = normalizeServerUrl(import.meta.env.VITE_SOCKET_URL || '');
	if (envUrl) {
		// Safety guard: never let dev sessions accidentally point to production.
		// Override can be bypassed only with explicit VITE_ALLOW_REMOTE_DEV=true.
		if (import.meta.env.DEV && import.meta.env.VITE_ALLOW_REMOTE_DEV !== 'true') {
			try {
				const parsed = new URL(envUrl);
				if (!isLocalHost(parsed.hostname)) {
					return { url: `${protocol}//${hostname}:3000`, source: 'env_override_dev_rewrite' };
				}
			} catch {
				// Invalid URL in dev override -> fail safe to local backend.
				return { url: `${protocol}//${hostname}:3000`, source: 'env_override_dev_rewrite_invalid' };
			}
		}
		return { url: envUrl, source: 'env_override' };
	}

	// 2. Tauri runtime (Windows often uses https://tauri.localhost, but runtime can vary by platform/build)
	if (isInTauri() || hostname === 'tauri.localhost' || protocol === 'tauri:') {
		if (import.meta.env.DEV) {
			return { url: `${protocol}//${hostname}:3000`, source: 'dev_tauri' };
		}
		return { url: `https://${brandConfig.domain}`, source: 'prod_tauri' };
	}

	// 3. Vite dev server — use the page's hostname with backend port 3001
	if (port === '5173') {
		return { url: `${protocol}//${hostname}:3000`, source: 'dev_vite' };
	}

	// 4. Direct container access: frontend on :3000, backend on :8080 on the same host.
	// Keep localhost and LAN/IP access working without requiring a separate reverse proxy.
	if (port === '3000') {
	    return { url: `${protocol}//${hostname}:3000`, source: 'docker_port_rewrite' };
	}

	// 5. Production: same-origin (platform routes /socket.io to backend)
	return { url: origin, source: 'same_origin' };
}
