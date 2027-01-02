import { derived, get, type Readable } from 'svelte/store';

import { listOfAllWindows } from '$lib/listOfAllWindows';
import { normalizeServerUrl, resolveServerUrl } from '$lib/serverUrl';

/**
 * Unified, device-local per-server settings. These never touch the server and
 * only affect the person who set them. Everything that is meaningfully
 * "per community" (rather than global to the device, or per-channel) lives
 * here, keyed by normalized server URL — mirroring the existing `following.ts`
 * per-server local state pattern.
 *
 * Layers, most specific wins except where noted:
 *   - message.isSpoiler        (per message)
 *   - channel.forceSpoiler     (per channel)
 *   - ServerSettings.unspoilAll (per server — overrides everything on the server)
 *   - ServerSettings.spoilAll   (per server)
 *   - global Spoiler All        (device-wide)
 */
export interface ServerSettings {
	/** Hide every message on this server behind a spoiler veil. */
	spoilAll: boolean;
	/** Force-reveal every message on this server, even spoilers ("server is king"). */
	unspoilAll: boolean;
	/** Channel IDs muted on this server only (your view). */
	mutedChannelIds: string[];
	/** Channels with your star in the list. */
	bookmarkedChannelIds: string[];
}

export type ServerSettingsState = Record<string, ServerSettings>;

const SERVER_SETTINGS_KEY = 'wabi.serverSettings';

const DEFAULT_SERVER_SETTINGS: ServerSettings = {
	spoilAll: false,
	unspoilAll: false,
	mutedChannelIds: [],
	bookmarkedChannelIds: []
};

const DEFAULT_STATE: ServerSettingsState = {};

function sanitizeStringArray(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

function sanitizeServerSettings(value: unknown): ServerSettings {
	const candidate = (value ?? {}) as Record<string, unknown>;
	return {
		spoilAll: candidate.spoilAll === true,
		unspoilAll: candidate.unspoilAll === true,
		mutedChannelIds: sanitizeStringArray(candidate.mutedChannelIds),
		bookmarkedChannelIds: sanitizeStringArray(candidate.bookmarkedChannelIds)
	};
}

function sanitizeServerSettingsState(value: unknown): ServerSettingsState {
	const candidate = (value ?? {}) as Record<string, unknown>;
	const nextState: ServerSettingsState = {};
	for (const [serverUrl, settings] of Object.entries(candidate)) {
		if (!serverUrl || typeof settings !== 'object' || Array.isArray(settings)) {
			continue;
		}
		const normalized = normalizeServerUrl(serverUrl);
		if (!normalized) continue;
		nextState[normalized] = sanitizeServerSettings(settings);
	}
	return nextState;
}

export function getActiveServerUrl(): string {
	return normalizeServerUrl(resolveServerUrl().url) || resolveServerUrl().url;
}

export const serverSettings = listOfAllWindows<ServerSettingsState>(SERVER_SETTINGS_KEY, sanitizeServerSettingsState, DEFAULT_STATE);

/** Read the merged settings for a server (falls back to defaults). */
export function getServerSettings(serverUrl: string = getActiveServerUrl()): ServerSettings {
	const normalized = normalizeServerUrl(serverUrl);
	if (!normalized) return { ...DEFAULT_SERVER_SETTINGS };
	return { ...DEFAULT_SERVER_SETTINGS, ...get(serverSettings)[normalized] };
}

/** Changes a server's settings, going by what is stored now: another window may have changed them. All of them back to default: nothing is kept. */
function changeServerSettings(serverUrl: string, change: (now: ServerSettings) => Partial<ServerSettings>): void {
	const url = normalizeServerUrl(serverUrl);
	if (!url) return;
	serverSettings.update((state) => {
		const now: ServerSettings = { ...DEFAULT_SERVER_SETTINGS, ...state[url] };
		const next: ServerSettings = { ...now, ...change(now) };
		const { [url]: _before, ...others } = state;
		const empty = !next.spoilAll && !next.unspoilAll && !next.mutedChannelIds.length && !next.bookmarkedChannelIds.length;
		return empty ? others : { ...others, [url]: next };
	});
}

export function updateServerSetting<K extends keyof ServerSettings>(
	key: K,
	value: ServerSettings[K],
	serverUrl: string = getActiveServerUrl()
): void {
	changeServerSettings(serverUrl, () => ({ [key]: value }));
}

// --- Spoiler convenience helpers (backwards-compatible surface) ---

export function setServerSpoilAll(enabled: boolean, serverUrl: string = getActiveServerUrl()): void {
	updateServerSetting('spoilAll', enabled, serverUrl);
}

export function setServerUnspoilAll(enabled: boolean, serverUrl: string = getActiveServerUrl()): void {
	updateServerSetting('unspoilAll', enabled, serverUrl);
}

export function toggleServerSpoilAll(serverUrl: string = getActiveServerUrl()): void {
	setServerSpoilAll(!getServerSettings(serverUrl).spoilAll, serverUrl);
}

export function toggleServerUnspoilAll(serverUrl: string = getActiveServerUrl()): void {
	setServerUnspoilAll(!getServerSettings(serverUrl).unspoilAll, serverUrl);
}

export const activeServerSettings: Readable<ServerSettings> = derived(
	serverSettings,
	($serverSettings): ServerSettings => {
		const serverUrl = getActiveServerUrl();
		return $serverSettings[serverUrl] ?? { ...DEFAULT_SERVER_SETTINGS };
	}
);

export const activeServerSpoilAll: Readable<boolean> = derived(
	activeServerSettings,
	($activeServerSettings): boolean => $activeServerSettings.spoilAll === true
);

export const activeServerUnspoilAll: Readable<boolean> = derived(
	activeServerSettings,
	($activeServerSettings): boolean => $activeServerSettings.unspoilAll === true
);

// --- Per-server channel lists: what is muted, and what has a star ---

export function isServerChannelMuted(channelId: string, serverUrl: string = getActiveServerUrl()): boolean {
	return getServerSettings(serverUrl).mutedChannelIds.includes(channelId);
}

/** Puts a channel on one of the lists, or takes it off. `on` is told whether it is there now. */
function keepOnList(list: 'mutedChannelIds' | 'bookmarkedChannelIds', channelId: string, on: (there: boolean) => boolean, serverUrl: string): void {
	const id = channelId.trim();
	if (!id) return;
	changeServerSettings(serverUrl, (now) => {
		const others = now[list].filter((known) => known !== id);
		return { [list]: on(now[list].includes(id)) ? [...others, id] : others };
	});
}

export function toggleServerMutedChannelId(channelId: string, serverUrl: string = getActiveServerUrl()): void {
	keepOnList('mutedChannelIds', channelId, (muted) => !muted, serverUrl);
}

/** A star for a channel in the list. It stays on this device like a mute: nobody elsewhere sees it. */
export function bookmarkChannel(channelId: string, on: boolean, serverUrl: string = getActiveServerUrl()): void {
	keepOnList('bookmarkedChannelIds', channelId, () => on, serverUrl);
}

export function clearServerMutedChannelIds(serverUrl: string = getActiveServerUrl()): void {
	updateServerSetting('mutedChannelIds', [], serverUrl);
}
