/** Lists of somebody's own pins, in the order they go to them, and how far that is. */
import type { MapWaypoint } from './mapWaypoints';

export interface SpotList { id: string; name: string; /** Pins by number. One that is gone is passed over, so bringing it back brings it back here too. */ pins: string[] }
export interface On { latitude: number; longitude: number }

export const MAX_LISTS = 50;

export function normalizeLists(value: unknown): SpotList[] {
	if (!Array.isArray(value)) return [];
	return value.slice(0, MAX_LISTS).flatMap((list) => {
		if (!list || typeof list.id !== 'string' || typeof list.name !== 'string' || !Array.isArray(list.pins)) return [];
		const pins: string[] = list.pins.filter((pin: unknown) => typeof pin === 'string');
		return [{ id: list.id.slice(0, 80), name: list.name.slice(0, 80), pins: [...new Set(pins)].slice(0, 100) }];
	});
}

export const spotsOf = (list: SpotList, pins: MapWaypoint[]): MapWaypoint[] =>
	list.pins.flatMap((id) => pins.find((pin) => pin.id === id) ?? []);

/** Puts one spot a place earlier or later, past those that are gone. */
export function moved(list: SpotList, pin: string, by: -1 | 1, pins: MapWaypoint[]): SpotList {
	const ids = spotsOf(list, pins).map(({ id }) => id), at = ids.indexOf(pin), to = at + by;
	if (at < 0 || to < 0 || to >= ids.length) return list;
	[ids[at], ids[to]] = [ids[to], ids[at]];
	return { ...list, pins: ids };
}

/** In metres, over the ground as the crow flies. */
export function metresBetween(a: On, b: On): number {
	const turn = Math.PI / 180;
	const north = Math.sin((b.latitude - a.latitude) * turn / 2), east = Math.sin((b.longitude - a.longitude) * turn / 2);
	return 2 * 6_371_008.8 * Math.asin(Math.min(1, Math.sqrt(north ** 2 + Math.cos(a.latitude * turn) * Math.cos(b.latitude * turn) * east ** 2)));
}
export const lengthOf = (spots: On[]): number => spots.reduce((sum, spot, at) => (at ? sum + metresBetween(spots[at - 1], spot) : 0), 0);

/** As people say it: 40 m, 850 m, 1.2 km, 340 km. */
export function farWords(metres: number, language: string): string {
	const far = metres >= 995;
	const value = far ? metres / 1000 : metres < 100 ? Math.round(metres) : Math.round(metres / 10) * 10;
	return new Intl.NumberFormat(language, { style: 'unit', unit: far ? 'kilometer' : 'meter', maximumFractionDigits: far && value < 100 ? 1 : 0 }).format(value);
}

/** The short way over the date line, so that a line from Fiji to Samoa does not go around the world. */
export function asLine(spots: On[]): [number, number][] {
	let before = 0;
	return spots.map(({ latitude, longitude }, at) => {
		const here = at ? longitude + 360 * Math.round((before - longitude) / 360) : longitude;
		before = here;
		return [here, latitude];
	});
}

