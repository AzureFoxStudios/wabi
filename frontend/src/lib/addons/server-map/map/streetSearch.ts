/**
 * What the map's search field finds: somebody's own spots, and every name on the piece of map that is
 * already loaded. Nobody is asked, so nobody learns what was typed.
 */
import type { Map as VectorMap } from 'maplibre-gl';
import type { IconName } from '$lib/components/ui/icons';
import { matchRank, ranked } from '$lib/suggestions/matching';
import { kindOf, nameOf, type StreetThing } from './streetThings';
import { metresBetween, spotsOf, type On, type SpotList } from './spotLists';
import type { MapWaypoint } from './mapWaypoints';

export interface Hit { id: string; title: string; hint: string; icon: IconName; run: () => void; /** It leaves Wabi: never by the Enter key alone. */ outside?: boolean }
export interface Section { id: string; label: string; hits: Hit[] }

/** Without accents and tone marks: whoever types "cafe" finds the "Café". */
export const plain = (text: string): string => text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().trim();

/** Kinds that people also call something else. The words stand in the locale files. */
export const ALSO = new Set(['cafe', 'restaurant', 'fuel', 'atm', 'pharmacy', 'toilet', 'convenience', 'hotel', 'subway', 'station', 'doctor', 'repair']);

const MANY = 6;
export function pinsNamed(query: string, pins: MapWaypoint[]): MapWaypoint[] {
	return ranked(pins, ({ name }) => matchRank(plain(query), [plain(name)]), MANY);
}
export function listsNamed(query: string, lists: SpotList[], pins: MapWaypoint[]): SpotList[] {
	return ranked(lists, (list) => Math.min(matchRank(plain(query), [plain(list.name)]), 3 + matchRank(plain(query), spotsOf(list, pins).map(({ name }) => plain(name)))), MANY);
}

/** The layers of the map that hold names, the ones people look for first. */
const LAYERS = ['poi', 'place', 'transportation_name', 'aerodrome_label', 'park', 'mountain_peak', 'water_name', 'waterway'];

function nearest(geometry: GeoJSON.Geometry, to: On): On | null {
	const all: number[][] = geometry.type === 'Point' ? [geometry.coordinates] : geometry.type === 'LineString' || geometry.type === 'MultiPoint' ? geometry.coordinates : geometry.type === 'MultiLineString' ? geometry.coordinates.flat() : [];
	let best: On | null = null, least = Infinity;
	for (const [longitude, latitude] of all) {
		const far = (longitude - to.longitude) ** 2 + (latitude - to.latitude) ** 2;
		if (far < least) { least = far; best = { latitude, longitude }; }
	}
	return best;
}

export type Named = StreetThing & { metres: number };
/** `wordsFor`: what else a kind of place is called, so that "coffee" finds the cafés. */
export function namesHere(map: Pick<VectorMap, 'getStyle' | 'querySourceFeatures' | 'getCenter'>, query: string, language: string, wordsFor: (kind: string) => string[]): Named[] {
	const typed = plain(query);
	const source = Object.entries(map.getStyle()?.sources ?? {}).find(([, { type }]) => type === 'vector')?.[0];
	if (!typed || !source) return [];
	const { lng, lat } = map.getCenter().wrap(), middle = { latitude: lat, longitude: lng };
	const kinds = new Map<string, number>();
	const byKind = (kind: string): number => {
		if (!kinds.has(kind)) kinds.set(kind, matchRank(typed, wordsFor(kind).map(plain)));
		return kinds.get(kind)!;
	};
	const found = new Map<string, { rank: number; thing: Named }>();
	for (const layer of LAYERS) for (const { properties, geometry } of map.querySourceFeatures(source, { sourceLayer: layer })) {
		const { name, local } = nameOf(properties, language);
		if (!name) continue;
		const names = [name, local, properties.name, properties['name:en'], properties['name:latin'], properties.ref].filter((one): one is string => typeof one === 'string' && one !== '').map(plain);
		const kind = kindOf(layer, properties), byName = matchRank(typed, names);
		const ofKind = layer === 'poi' && typed.length > 1 ? byKind(kind) : Infinity;
		// Whoever types "pharmacy" wants the one around the corner, whatever it is called.
		const rank = byName === 0 ? 0 : ofKind === 0 ? 1 : Number.isFinite(byName) ? byName : ofKind === 1 ? 3 : Infinity;
		if (!Number.isFinite(rank)) continue;
		const at = nearest(geometry, middle);
		if (!at) continue;
		const metres = metresBetween(middle, at);
		// A street lies in many pieces, and a shop at the edge of a piece in two.
		const key = layer === 'poi' ? `${name}:${at.latitude.toFixed(4)}:${at.longitude.toFixed(4)}` : `${layer}:${name}`;
		const before = found.get(key);
		if (!before || metres < before.thing.metres) found.set(key, { rank, thing: { ...at, name, local, kind, near: '', metres } });
	}
	return ranked([...found.values()].sort((a, b) => a.thing.metres - b.thing.metres), ({ rank }) => rank, 8).map(({ thing }) => thing);
}
