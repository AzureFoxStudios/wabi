/** Other maps that show the same spot, for what ours cannot do. Nothing is sent before somebody picks one. */
import type { MapSpot } from '$lib/mapSpot';

export interface Elsewhere { id: 'google' | 'osm' | 'apple' | 'phone'; href: string }

/** `agent`: what the browser says it is. `inApp`: our own app, which hands out web addresses only. */
export function elsewhere({ latitude, longitude, zoom, name }: MapSpot, agent: string, inApp: boolean): Elsewhere[] {
	const at = `${latitude.toFixed(6)},${longitude.toFixed(6)}`, near = Math.round(Math.max(3, Math.min(19, zoom))), called = encodeURIComponent(name);
	const found: Elsewhere[] = [
		// With its name, Google shows the shop itself with its hours and reviews, and not a bare pin.
		{ id: 'google', href: name ? `https://www.google.com/maps/search/${called}/@${at},${near}z` : `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(at)}` },
		{ id: 'osm', href: `https://www.openstreetmap.org/?mlat=${latitude.toFixed(6)}&mlon=${longitude.toFixed(6)}#map=${near}/${latitude.toFixed(6)}/${longitude.toFixed(6)}` }
	];
	if (/iPhone|iPad|Macintosh/.test(agent)) found.push({ id: 'apple', href: `https://maps.apple.com/?ll=${at}&q=${called || at}` });
	// Organic Maps and the like, which find the way without a connection.
	if (/Android/.test(agent) && !inApp) found.push({ id: 'phone', href: `geo:${at}?q=${at}${name ? `(${called.replaceAll('(', '%28').replaceAll(')', '%29')})` : ''}` });
	return found;
}

/** The same words looked for on another map, near where ours stands: to a kilometre, never to the door. */
export function searchElsewhere(words: string, near: { latitude: number; longitude: number } | null): Elsewhere[] {
	const called = encodeURIComponent(words), at = near && [near.latitude.toFixed(2), near.longitude.toFixed(2)];
	return [
		{ id: 'google', href: `https://www.google.com/maps/search/${called}${at ? `/@${at.join(',')},14z` : ''}` },
		{ id: 'osm', href: `https://www.openstreetmap.org/search?query=${called}${at ? `#map=14/${at.join('/')}` : ''}` }
	];
}
