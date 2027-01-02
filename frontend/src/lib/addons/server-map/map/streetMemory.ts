/**
 * What the street map keeps for one person on this device: where they left it, where home is, their
 * pins and their lists. None of it is ever sent.
 */
import { get, writable } from 'svelte/store';
import { getStoredDbUserId } from '$lib/authSession';
import { currentUser } from '$lib/presenceIdentity';
import { getServerUrl } from '$lib/serverUrl';
import { MAX_PINS, normalizeWaypoints, type MapWaypoint } from './mapWaypoints';
import { normalizeLists, type SpotList } from './spotLists';

export interface MapView { latitude: number; longitude: number; zoom: number }

/** The account's number is known before the connection is there, and without one. */
function owner(): string {
	const account = getStoredDbUserId(getServerUrl());
	return account ? `user-${account}` : get(currentUser)?.id || 'offline';
}
const key = (what: 'view' | 'home' | 'waypoints' | 'lists', whose = owner()): string => `wabi:map-${what}:v1:${encodeURIComponent(getServerUrl())}:${whose}`;

/** Goes up when home, a pin or a list changed, so that every map on the screen shows it. Another window tells through the storage. */
export const changed = writable(0);
export function watchOtherWindows(): () => void {
	const heard = ({ key: one }: StorageEvent) => { if (one === null || (['home', 'waypoints', 'lists'] as const).some((what) => one === key(what))) changed.update((n) => n + 1); };
	window.addEventListener('storage', heard);
	return () => window.removeEventListener('storage', heard);
}

function read(what: Parameters<typeof key>[0]): unknown {
	try { return JSON.parse(localStorage.getItem(key(what)) ?? 'null'); } catch { return null; }
}
/** False when this device keeps nothing, as in a private window that is full or closed for storage. */
function write(what: Parameters<typeof key>[0], value: unknown): boolean {
	try {
		if (value === null) localStorage.removeItem(key(what));
		else localStorage.setItem(key(what), JSON.stringify(value));
		if (what !== 'view') changed.update((n) => n + 1);
		return true;
	} catch { return false; }
}

export function asView(value: unknown): MapView | null {
	const { latitude, longitude, zoom } = (value ?? {}) as Partial<MapView>;
	if (![latitude, longitude, zoom].every(Number.isFinite) || Math.abs(latitude!) > 85 || Math.abs(longitude!) > 180) return null;
	return { latitude: latitude!, longitude: longitude!, zoom: Math.min(22, Math.max(0, zoom!)) };
}

export const lastView = (): MapView | null => asView(read('view'));
export const keepView = (view: MapView): boolean => write('view', view);
export const home = (): MapView | null => asView(read('home'));
export const keepHome = (view: MapView | null): boolean => write('home', view);
export function pins(): MapWaypoint[] {
	const own = normalizeWaypoints(read('waypoints'));
	// The map used to ask who somebody is once, often before it was known: pins from then lie under nobody's name.
	// Only an account takes them over: a guest has another name after the next connection, and they would be gone with this one.
	if (!getStoredDbUserId(getServerUrl())) return own;
	const nobody = key('waypoints', 'offline');
	try {
		const lost = normalizeWaypoints(JSON.parse(localStorage.getItem(nobody) ?? 'null'));
		if (!lost.length || own.length + lost.length > MAX_PINS) return own;
		const all = [...own, ...lost.filter(({ id }) => !own.some((pin) => pin.id === id))];
		if (keepPins(all)) { localStorage.removeItem(nobody); return all; }
	} catch { /* They stay where they are. */ }
	return own;
}
export const keepPins = (list: MapWaypoint[]): boolean => write('waypoints', list);
export const lists = (): SpotList[] => normalizeLists(read('lists'));
export const keepLists = (all: SpotList[]): boolean => write('lists', all);

/** The whole world, turned to the side this device's clock says it is on. Nobody is asked for that. Just below 1 it is one piece of 50 KB, from 1 on it is four of 110. */
export const world = (minutesBehind = new Date().getTimezoneOffset()): MapView =>
	({ latitude: 20, longitude: Math.max(-180, Math.min(180, -minutesBehind / 4)), zoom: 0.99 });
