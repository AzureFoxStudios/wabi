import { browser } from '$app/environment';
import { writable } from 'svelte/store';
import { brandConfig } from '$lib/branding';
import { communityServerBefore, hasForeignScheme, type Ask } from './serverAddress';

export { hasForeignScheme };

/** Where the next new window starts. All windows share these, so one that is open never follows them. */
const NEXT_WINDOW = { url: 'wabi.nextWindow.serverUrl', remember: 'wabi.nextWindow.remember', at: 'wabi.nextWindow.chosenAt' };
/**
 * The same until January 2027. A tab that still runs that version follows these all the time, so
 * nothing writes them any more: it stays where it is until it loads this version.
 */
const BEFORE = { url: 'wabi.serverUrl', remember: 'wabi.serverUrlRemember', at: 'wabi.serverUrlCachedAt' };
/** This window's server, for a reload. Empty: nobody has chosen one here. */
const TAB_URL_KEY = 'wabi.serverUrlOfTab';
/** Where a window kept its server with "remember" off until January 2027. Only read. */
const SESSION_URL_KEY = 'wabi.serverUrlSession';
const URL_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
/**
 * Where the app files things while nobody has picked a server in it. Only the name of a drawer, kept
 * because notes from before lie in it. Nothing is asked there: a name on the internet can belong to
 * somebody else one day, and whoever owns it would decide what the app's first screen looks like.
 */
const NO_SERVER_YET = 'https://wabi.chat';

/**
 * The server chosen for this window, or null while nobody chose one. It is read once, when the page
 * loads. After that only what somebody does in this window changes it.
 */
let chosenHere: string | null = browser ? chosenAtStart() : null;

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
		// Chromium lets a space in a host name through and writes it as %20: a sentence is no server.
		if (parsed.hostname.includes('%')) return null;
		const normalizedPath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
		return `${parsed.origin}${normalizedPath}`;
	} catch {
		return null;
	}
}

function chosenAtStart(): string | null {
	let chosen: string | null = null;
	try {
		const ofWindow = sessionStorage.getItem(TAB_URL_KEY);
		chosen = ofWindow || sessionStorage.getItem(SESSION_URL_KEY)
			|| (ofWindow === null ? (tabFromBefore() ? startOf(BEFORE) : serverForNewWindows()) : null);
	} catch {
		// Storage is best effort; fallback to auto-resolved URL.
	}
	keepForReload(chosen);
	return chosen;
}

function keepForReload(chosen: string | null): void {
	try {
		sessionStorage.setItem(TAB_URL_KEY, chosen ?? '');
		sessionStorage.removeItem(SESSION_URL_KEY);
	} catch {
		// Then a reload starts where a new window would.
	}
}

/** Signed in, but without a note of its server: this tab was open before windows kept one. */
function tabFromBefore(): boolean {
	return Object.keys(sessionStorage).some((key) => key.startsWith('wabi_auth_token:'));
}

function startOf(keys: typeof NEXT_WINDOW): string | null {
	if (localStorage.getItem(keys.remember) !== 'true') return null;
	const chosenAt = parseInt(localStorage.getItem(keys.at) || '0', 10);
	return chosenAt > 0 && Date.now() - chosenAt > URL_CACHE_TTL_MS ? null : localStorage.getItem(keys.url);
}

function sharedKeys(): typeof NEXT_WINDOW {
	return localStorage.getItem(NEXT_WINDOW.remember) === null ? BEFORE : NEXT_WINDOW;
}

function serverForNewWindows(): string | null {
	return startOf(sharedKeys());
}

export function getConfiguredServerUrl(): string | null {
	return chosenHere;
}

/**
 * A new window would start somewhere else: this one's server was chosen for it alone ("remember" off,
 * private access, a copied link), or another window has gone to another server since.
 */
export function serverIsThisWindowsOnly(): boolean {
	if (!browser) return false;
	try {
		return serverForNewWindows() !== chosenHere;
	} catch {
		return false;
	}
}

export function getConfiguredServerRememberPreference(): boolean {
	if (!browser) return true;
	try {
		return localStorage.getItem(sharedKeys().remember) !== 'false';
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
		plan(null);
		moveTo(normalized, remember);
	}

	return normalized;
}

function startNewWindowsOn(url: string, remember: boolean): void {
	try {
		if (remember) {
			localStorage.setItem(NEXT_WINDOW.url, url);
			localStorage.setItem(NEXT_WINDOW.at, Date.now().toString());
		} else {
			localStorage.removeItem(NEXT_WINDOW.url);
		}
		localStorage.setItem(NEXT_WINDOW.remember, String(remember));
	} catch {
		// No room, or not allowed: this window still goes where it was told to.
	}
}

/**
 * The server somebody chose while this page is still on screen. On a bad line it stays there until
 * the new one answers, and until then the window is on its old server: what is written goes there.
 */
export const leavingFor = writable<string | null>(null);
/** What to write down once the page really goes. `remember` is null when new windows start where they did. */
let nextLoad: { url: string; remember: boolean | null } | null = null;
/** The browser asked "Leave this page?" on the way there. */
let asked = false;

function plan(next: typeof nextLoad): void {
	takeBack();
	nextLoad = next;
	asked = false;
	leavingFor.set(next?.url ?? null);
	writeAhead();
}

function writeDown(next: NonNullable<typeof nextLoad>): void {
	if (next.remember !== null) startNewWindowsOn(next.url, next.remember);
	keepForReload(next.url);
}

/** Undoes `writeAhead`. */
let takeBack = (): void => {};

/**
 * A page that is still loading, for example a picture on a bad line, goes without `pagehide`. So the
 * plan is written down at once, and taken back when the page has loaded after all or somebody stays.
 */
function writeAhead(): void {
	if (!nextLoad || !['loading', 'interactive'].includes(globalThis.document?.readyState)) return;
	const { url, remember } = nextLoad;
	const shared = Object.values(NEXT_WINDOW);
	let before: (string | null)[] = [];
	try { before = shared.map((key) => localStorage.getItem(key)); } catch { /* nothing kept, nothing to put back */ }
	writeDown(nextLoad);
	takeBack = () => {
		takeBack = () => {};
		keepForReload(chosenHere);
		try {
			// Another window may have gone somewhere since. That stands.
			if (remember === null || localStorage.getItem(NEXT_WINDOW.url) !== (remember ? url : null)) return;
			before.forEach((value, index) => { if (value === null) localStorage.removeItem(shared[index]); else localStorage.setItem(shared[index], value); });
		} catch {
			// Then new windows start where this one wanted to go.
		}
	};
}

/**
 * Go to another server with the next load of this page, which the caller starts. Nothing is written
 * before the page goes, so whoever stays, or clicks back, is where they were. `onlyHere` leaves
 * where new windows start alone.
 */
export function goToServerOnLoad(url: string, onlyHere = false, remember = getConfiguredServerRememberPreference()): void {
	const normalized = normalizeServerUrl(url);
	if (browser && normalized) plan({ url: normalized, remember: onlyHere ? null : remember });
}

/** Whoever was asked "Leave this page?" and goes on here has stayed. Then the way to the other server is dropped. */
export function stayedAfterAll(): boolean {
	if (!asked) return false;
	plan(null);
	return true;
}

if (browser) {
	// Staying looks like a slow new page. Only the next attempt to leave shows that they stayed.
	window.addEventListener?.('beforeunload', (event) => {
		if (asked) plan(null);
		else if (nextLoad) setTimeout(() => { asked = nextLoad !== null && (event.defaultPrevented || Boolean(event.returnValue)); });
	});
	window.addEventListener?.('pagehide', () => {
		if (nextLoad) writeDown(nextLoad);
	});
	// From now on the page says when it goes.
	window.addEventListener?.('load', () => takeBack());
	// The way back can show this very page again. It is still on its own server.
	window.addEventListener?.('pageshow', (event) => {
		if (!event.persisted) return;
		plan(null);
		keepForReload(chosenHere);
	});
	stillInUse();
}

/** Somebody uses the server that new windows start on, so it is not forgotten after 30 days, or is remembered again. */
export function stillInUse(): void {
	try {
		const keys = sharedKeys();
		if (chosenHere && localStorage.getItem(keys.remember) === 'true' && localStorage.getItem(keys.url) === chosenHere) startNewWindowsOn(chosenHere, true);
	} catch {
		// Without storage there is nothing to forget.
	}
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

/** Use a server in this window until another one is chosen here, and leave where new windows start alone. */
export function useServerInThisTab(url: string): void {
	const normalized = normalizeServerUrl(url);
	if (!browser || !normalized) return;
	chosenHere = normalized;
	keepForReload(normalized);
	activeServerUrl.set(normalized);
}

/**
 * Going to a typed address, which the caller starts. A place on this very server brings this window to
 * this server too, even when another one is remembered. Anywhere else drops the way to one pressed before.
 */
export function useServerForDestination(to: string): void {
	if (!browser) return;
	if (new URL(to, window.location.href).origin === window.location.origin) goToServerOnLoad(window.location.origin, true);
	else plan(null);
}

/** The same community at another address. New windows start there too, unless they start on another server anyway. */
export function moveToServerAddress(url: string): void {
	const normalized = normalizeServerUrl(url);
	if (!browser || !normalized) return;
	// Somebody who is on the way to another server still gets there: that is written down after this.
	takeBack();
	if (serverIsThisWindowsOnly()) useServerInThisTab(normalized);
	else moveTo(normalized, getConfiguredServerRememberPreference());
	writeAhead();
}

function moveTo(url: string, remember: boolean): void {
	startNewWindowsOn(url, remember);
	useServerInThisTab(url);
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
		const kept = normalizeServerUrl(serverForNewWindows() ?? '');
		if (kept) return kept;
	} catch { /* then nothing is remembered */ }
	return unchosenServer().url;
}

/** The app is open and nobody has picked a server in it yet, so there is nobody to ask. */
export function noServerYet(): boolean {
	return browser && !chosenHere && unchosenServer().source === 'prod_tauri';
}

/** A request that would go to the drawer's name instead of a server somebody picked. */
export function goesToNobody(url: string): boolean {
	return noServerYet() && (url === NO_SERVER_YET || url.startsWith(`${NO_SERVER_YET}/`));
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
		return { url: NO_SERVER_YET, source: 'prod_tauri' };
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
