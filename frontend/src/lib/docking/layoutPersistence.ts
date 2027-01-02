import { browser } from '$app/environment';
import { getApiBase } from '$lib/api';
import { accountTokenSubject } from '$lib/apiRequest';
import { getAuthToken, getStoredDbUserId, isGuestToken } from '$lib/authSession';
import { connected } from '$lib/socketConnectionState';
import {
	createDefaultLayoutState,
	deserializeLayoutState,
	type LayoutStateV1,
	serializeLayoutState
} from './layoutSchema';

const STORAGE_KEY = 'wabi:dock-layout:v1';

// ─── Remote API persistence (server sync) ───────────────────────────────────

const API_LAYOUT_KEY = 'wabi:dock-layout:remote:v1';
const API_DEBOUNCE_MS = 2000;

let apiSaveTimer: ReturnType<typeof setTimeout> | null = null;

/** Taken together with the key: an answer can take long, and by then the page may be on another server. */
function layoutApiUrl(): string {
	return `${getApiBase()}/api/user/layout`;
}

/** Whose sign-in this is. Each window has its own; what the browser remembers is shared by all of them. Guests have one layout together: their accounts do not last. */
const accountOf = (token: string | null): string =>
	isGuestToken(token) ? '' : accountTokenSubject(token) ?? String(getStoredDbUserId() ?? '');

/** A layout names the rooms of one server and the private chats of one account, so each account of each server has its own here. The one from before belongs to whoever comes first. */
function ofThisAccount(key: string): string {
	const shared = `${key}:${getApiBase()}`;
	const own = `${shared}:${accountOf(getAuthToken())}`;
	for (const older of [shared, key]) {
		const before = localStorage.getItem(older);
		if (before === null) continue;
		if (localStorage.getItem(own) === null) localStorage.setItem(own, before);
		localStorage.removeItem(older);
	}
	return own;
}

interface StoredLayout {
	state: LayoutStateV1;
	/** When it was changed, in milliseconds. */
	updatedAt: number;
	/** The server and the account that have yet to get it. Absent once they have it. */
	unsent?: string;
}

/** A change belongs to the server and the account it was made for. */
const whose = (url = layoutApiUrl(), token = getAuthToken()): string => `${url} ${accountOf(token)}`;

/** The server counts in microseconds. */
const inMilliseconds = (at: number): number => (at > 1e14 ? at / 1000 : at);

/** The panels as they were changed here, while this account has yet to get them and saved nothing after that. */
function unsentLayout(savedAt: number | null | undefined): StoredLayout | null {
	const local = loadRemoteFromStorage();
	return local?.unsent === whose() && inMilliseconds(savedAt ?? 0) <= local.updatedAt ? local : null;
}

/** The account has these panels now. What was changed here since that save `began` is newer than it, also by the clock. */
function layoutArrived(layout: unknown, forWhom: string, began: number): void {
	const local = loadRemoteFromStorage();
	if (!local || local.unsent !== forWhom) return;
	if (JSON.stringify(layout) === serializeLayoutState(local.state)) saveRemoteToStorage(local.state, local.updatedAt);
	else if (local.updatedAt >= began) saveRemoteToStorage(local.state, Math.max(Date.now(), local.updatedAt), forWhom);
}

function loadRemoteFromStorage(): StoredLayout | null {
	try {
		const raw = localStorage.getItem(ofThisAccount(API_LAYOUT_KEY));
		if (!raw) return null;
		const parsed = JSON.parse(raw);
		return {
			state: parsed.state ?? parsed,
			updatedAt: parsed.updatedAt ?? Date.now(),
			unsent: parsed.unsent
		};
	} catch {
		return null;
	}
}

function saveRemoteToStorage(state: LayoutStateV1, updatedAt: number, unsent?: string): void {
	localStorage.setItem(ofThisAccount(API_LAYOUT_KEY), JSON.stringify({ state, updatedAt, unsent }));
}

async function loadFromServer(token: string): Promise<{ layoutJson: string | null; updatedAt: number | null } | null> {
	try {
		const res = await fetch(layoutApiUrl(), {
			headers: { Authorization: `Bearer ${token}` }
		});
		if (!res.ok) return null;
		return await res.json();
	} catch {
		return null;
	}
}

/**
 * The server stores ONE keyed container per user
 * ({layout, theme, railDensity, railSide}) and rejects unknown top-level
 * keys — so every writer must GET-merge-PUT instead of blind-replacing,
 * or modules clobber each other and the whitelist 422s.
 */
export function mergeIntoServerContainer(token: string, slot: string, value: unknown, url = layoutApiUrl()): Promise<boolean> {
	// One GET-merge-PUT at a time in this tab: the layout writer and the rail writer (Settings ›
	// Appearance) share the container, and two overlapping round trips would each GET the old
	// container so the later PUT reverts the other's slot (a lost update).
	const run = containerWrites.then(() => mergeOnce(url, token, slot, value));
	containerWrites = run.catch(() => false);
	return run;
}

let containerWrites: Promise<unknown> = Promise.resolve();

async function mergeOnce(url: string, token: string, slot: string, value: unknown): Promise<boolean> {
	const headers = {
		'Content-Type': 'application/json',
		Authorization: `Bearer ${token}`
	};
	const [forWhom, began] = [whose(url, token), Date.now()];
	let container: Record<string, unknown> = {};
	let unsent: StoredLayout | null = null;
	try {
		const res = await fetch(url, { headers });
		// Without what the server has, a write would throw the other slots away.
		if (!res.ok) return false;
		const body = (await res.json()) as { layoutJson?: string | null; updatedAt?: number | null };
		// The container has one time for all its slots. Panels still to be sent go along: after this write they would
		// look older than what the account has, and be thrown away.
		if (slot !== 'layout' && token === getAuthToken()) unsent = unsentLayout(body?.updatedAt);
		if (body?.layoutJson) {
			const parsed = JSON.parse(body.layoutJson) as unknown;
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
				container = parsed as Record<string, unknown>;
			}
		}
	} catch {
		return false;
	}
	container[slot] = value;
	if (unsent) container.layout = JSON.parse(serializeLayoutState(unsent.state));
	try {
		const res = await fetch(url, {
			method: 'PUT',
			headers,
			body: JSON.stringify({ layoutJson: JSON.stringify(container) })
		});
		if (res.ok) layoutArrived(container.layout, forWhom, began);
		return res.ok;
	} catch {
		return false;
	}
}

/**
 * Load layout state with server merge. The account's copy counts, because it can come from another device.
 * Only what was changed here and never got there (no line, or the page closed right after) comes first and
 * is sent now, unless the account's copy was saved later than that.
 * Never throws — returns null on any error.
 */
export async function loadLayoutState(): Promise<LayoutStateV1 | null> {
	const local = loadRemoteFromStorage();
	const token = getAuthToken();

	if (!token) {
		return local?.state ?? null;
	}

	const server = await loadFromServer(token);
	const unsent = server && unsentLayout(server.updatedAt);
	if (unsent) {
		sendSoon(token, unsent.state);
		return unsent.state;
	}
	if (!server || server.layoutJson === null) {
		return local?.state ?? null;
	}

	if (server.updatedAt !== null) {
		// Finding 25: never JSON.parse raw server layout outside a guard —
		// deserializeLayoutState validates/migrates and falls back to default.
		try {
			// Server stores the keyed container ({layout, ...}); legacy blobs
			// may hold the raw docking state — unwrap defensively.
			let rawLayout = server.layoutJson;
			try {
				const container = JSON.parse(server.layoutJson) as Record<string, unknown>;
				if (container && typeof container === 'object' && !Array.isArray(container) && 'layout' in container) {
					rawLayout = JSON.stringify(container.layout);
				}
			} catch {}
			const parsed = deserializeLayoutState(rawLayout);
			saveRemoteToStorage(parsed, inMilliseconds(server.updatedAt));
			return parsed;
		} catch (err) {
			console.warn('[Docking] Server layoutJson invalid; using local/default:', err);
			return local?.state ?? null;
		}
	}

	return local?.state ?? null;
}

/**
 * Persist layout to server: localStorage instant, API debounced fire-and-forget.
 */
export function queuePersist(state: LayoutStateV1): void {
	const updatedAt = Date.now();
	const token = getAuthToken();

	// 1. LocalStorage — instant
	saveRemoteToStorage(state, updatedAt, token ? whose() : undefined);

	// 2. API — debounced, fire-and-forget
	if (token) sendSoon(token, state);
}

/** This window has sent its panels, or tried to. What is unsent now is what it shows, and not left from another visit. */
let tried = false;
// Once the line is back they go by themselves. Anything else the account saves first would make them look out of date.
connected.subscribe((on) => {
	const token = on && tried ? getAuthToken() : null;
	const unsent = token && unsentLayout(null);
	if (token && unsent) sendSoon(token, unsent.state);
});

function sendSoon(token: string, state: LayoutStateV1, url = layoutApiUrl()): void {
	tried = true;
	if (apiSaveTimer) clearTimeout(apiSaveTimer);
	apiSaveTimer = setTimeout(async () => {
		// Serialize through the schema so the stored slot is always migrated/valid.
		const ok = await mergeIntoServerContainer(token, 'layout', JSON.parse(serializeLayoutState(state)), url);
		// Finding 27: surface failed layout saves (local already persisted)
		if (!ok) {
			console.warn('[Docking] Layout save failed: HTTP error');
		}
	}, API_DEBOUNCE_MS);
}

/**
 * Clear all persisted remote layout data (call on logout).
 */
export function clearPersistedRemoteLayout(): void {
	localStorage.removeItem(ofThisAccount(API_LAYOUT_KEY));
	if (apiSaveTimer) {
		clearTimeout(apiSaveTimer);
		apiSaveTimer = null;
	}
}

function loadFromLocalStorage(): LayoutStateV1 | null {
	if (!browser) return null;
	try {
		const serialized = localStorage.getItem(ofThisAccount(STORAGE_KEY));
		return deserializeLayoutState(serialized);
	} catch (error) {
		console.warn('[Docking] Failed to parse local layout state:', error);
		return null;
	}
}

function saveToLocalStorage(state: LayoutStateV1): boolean {
	if (!browser) return false;
	try {
		localStorage.setItem(ofThisAccount(STORAGE_KEY), serializeLayoutState(state));
		return true;
	} catch (error) {
		console.warn('[Docking] Failed to persist local layout state:', error);
		return false;
	}
}

export async function loadPersistedLayoutState(): Promise<LayoutStateV1> {
	return loadFromLocalStorage() || createDefaultLayoutState();
}

export async function persistLayoutState(state: LayoutStateV1): Promise<void> {
	saveToLocalStorage(state);
}
