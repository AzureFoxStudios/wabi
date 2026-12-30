import { browser } from '$app/environment';
import { getApiBase } from '$lib/api';
import { getAuthToken, getStoredDbUserId } from '$lib/authSession';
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

/** Resolve at call time so remote-server mode tracks getServerUrl(). */
function layoutApiUrl(): string {
	return `${getApiBase()}/api/user/layout`;
}

interface StoredLayout {
	state: LayoutStateV1;
	/** When it was changed, in milliseconds. */
	updatedAt: number;
	/** The server and the account that have yet to get it. Absent once they have it. */
	unsent?: string;
}

/** A change belongs to the server and the account it was made for. */
const whose = (): string => `${getApiBase()} ${getStoredDbUserId() ?? ''}`;

/** The server counts in microseconds. */
const inMilliseconds = (at: number): number => (at > 1e14 ? at / 1000 : at);

function loadRemoteFromStorage(): StoredLayout | null {
	try {
		const raw = localStorage.getItem(API_LAYOUT_KEY);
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
	localStorage.setItem(API_LAYOUT_KEY, JSON.stringify({ state, updatedAt, unsent }));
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
export function mergeIntoServerContainer(token: string, slot: string, value: unknown): Promise<boolean> {
	// One GET-merge-PUT at a time in this tab: the layout writer and the rail writer (Settings ›
	// Appearance) share the container, and two overlapping round trips would each GET the old
	// container so the later PUT reverts the other's slot (a lost update).
	const run = containerWrites.then(() => mergeOnce(token, slot, value));
	containerWrites = run.catch(() => false);
	return run;
}

let containerWrites: Promise<unknown> = Promise.resolve();

async function mergeOnce(token: string, slot: string, value: unknown): Promise<boolean> {
	const headers = {
		'Content-Type': 'application/json',
		Authorization: `Bearer ${token}`
	};
	let container: Record<string, unknown> = {};
	try {
		const res = await fetch(layoutApiUrl(), { headers });
		// Without what the server has, a write would throw the other slots away.
		if (!res.ok) return false;
		const body = (await res.json()) as { layoutJson?: string | null };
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
	try {
		const res = await fetch(layoutApiUrl(), {
			method: 'PUT',
			headers,
			body: JSON.stringify({ layoutJson: JSON.stringify(container) })
		});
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
	if (!server || server.layoutJson === null) {
		return local?.state ?? null;
	}

	if (local?.unsent === whose() && inMilliseconds(server.updatedAt ?? 0) <= local.updatedAt) {
		sendSoon(token, local.state, local.updatedAt);
		return local.state;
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
	if (token) sendSoon(token, state, updatedAt);
}

function sendSoon(token: string, state: LayoutStateV1, updatedAt: number): void {
	if (apiSaveTimer) clearTimeout(apiSaveTimer);
	apiSaveTimer = setTimeout(async () => {
		// Serialize through the schema so the stored slot is always migrated/valid.
		const ok = await mergeIntoServerContainer(token, 'layout', JSON.parse(serializeLayoutState(state)));
		// Finding 27: surface failed layout saves (local already persisted)
		if (!ok) {
			console.warn('[Docking] Layout save failed: HTTP error');
		} else if (loadRemoteFromStorage()?.updatedAt === updatedAt) {
			// Nothing was changed meanwhile, so the server has what stands here.
			saveRemoteToStorage(state, updatedAt);
		}
	}, API_DEBOUNCE_MS);
}

/**
 * Clear all persisted remote layout data (call on logout).
 */
export function clearPersistedRemoteLayout(): void {
	localStorage.removeItem(API_LAYOUT_KEY);
	if (apiSaveTimer) {
		clearTimeout(apiSaveTimer);
		apiSaveTimer = null;
	}
}

function loadFromLocalStorage(): LayoutStateV1 | null {
	if (!browser) return null;
	try {
		const serialized = localStorage.getItem(STORAGE_KEY);
		return deserializeLayoutState(serialized);
	} catch (error) {
		console.warn('[Docking] Failed to parse local layout state:', error);
		return null;
	}
}

function saveToLocalStorage(state: LayoutStateV1): boolean {
	if (!browser) return false;
	try {
		localStorage.setItem(STORAGE_KEY, serializeLayoutState(state));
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
