import { writable } from 'svelte/store';

/**
 * A spot on the street map that somebody passes on: `/c/?ref=spot#13.75630,100.50180,17,Som%20Tam`.
 * Everything about it stands behind the `#`, which a browser never sends, so a server that hands out the
 * page does not learn which spot was opened. The name is only what the sender's map called it.
 */
export interface MapSpot {
	latitude: number;
	longitude: number;
	zoom: number;
	name: string;
}

const MAX_NAME = 80;
/** Line breaks, marks nobody sees, and marks that turn the reading direction around: a name must not rearrange what stands beside it. */
const UNSEEN = /[\p{Cc}\u00ad\u061c\u200b\u2060-\u2064\ufeff\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu;

const SEEN = /[\p{L}\p{N}\p{S}]/u;

export function spotName(name: unknown): string {
	if (typeof name !== 'string') return '';
	const words = [...name.replace(UNSEEN, ' ').replace(/\s+/g, ' ').trim()].slice(0, MAX_NAME).join('').trim();
	return SEEN.test(words) ? words : '';
}

/** Letters of any script stay readable; everything that could end a link, or a link in brackets, is written as %. */
const inLink = (name: string): string =>
	name.replace(/[\x20-\x2c\x2e\x2f:-@[-`{-~]/g, (sign) => `%${sign.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);

const onEarth = (latitude: number, longitude: number): boolean =>
	Number.isFinite(latitude) && Number.isFinite(longitude) && Math.abs(latitude) <= 85 && Math.abs(longitude) <= 180;
const between = (least: number, value: number, most: number): number => Math.min(most, Math.max(least, value));

export function spotLink(spot: MapSpot, server: string): string {
	const name = inLink(spotName(spot.name));
	return `${server}/c/?ref=spot#${spot.latitude.toFixed(5)},${spot.longitude.toFixed(5)},${Number(between(1, spot.zoom, 20).toFixed(1))}${name ? `,${name}` : ''}`;
}

/** The spot a link names. Null when it is no such link, or lies nowhere. */
export function readSpot(url: URL): MapSpot | null {
	if (!/^\/c\/?$/.test(url.pathname) || url.searchParams.get('ref') !== 'spot') return null;
	const match = /^#(-?\d{1,2}(?:\.\d{1,8})?),(-?\d{1,3}(?:\.\d{1,8})?)(?:,(\d{1,2}(?:\.\d{1,2})?)(?:,(.*))?)?$/s.exec(url.hash);
	if (!match) return null;
	const [latitude, longitude] = [Number(match[1]), Number(match[2])];
	if (!onEarth(latitude, longitude)) return null;
	let name = '';
	try { name = decodeURIComponent(match[4] ?? ''); } catch { /* a cut-off link still has its spot */ }
	return { latitude, longitude, zoom: between(1, Number(match[3] ?? 16), 20), name: spotName(name) };
}

/** Whichever server it is from. Nothing has to be fetched to show what it is. */
export function isSpotLink(address: string): boolean {
	try { return readSpot(new URL(address)) !== null; } catch { return false; }
}

/** What goes into the message box: the words people see, with the link behind them. `otherwise`: when nothing of them can be shown. */
export const spotMessage = (words: string, link: string, otherwise = '…'): string =>
	`[${spotName(spotName(words).replace(/[[\]\\<>]/g, ' ')) || otherwise}](${link})`;

/** A spot somebody asked for with a link. The map that is open takes it, or the one that opens next. */
export const askedSpot = writable<MapSpot | null>(null);
