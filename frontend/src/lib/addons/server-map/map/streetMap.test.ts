import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { elsewhere } from './elsewhere';
import { lighter } from './streetStyle';
import { distanceTo, kindOf, nameOf } from './streetThings';

const noodles = { class: 'restaurant', subclass: 'restaurant', name: 'ก๋วยเตี๋ยวเรือ', 'name:en': 'Boat Noodles', 'name:latin': 'Kuaitiao Ruea' };

test('a shop is called what this person can read, with the sign at the door under it', () => {
	expect(nameOf(noodles, 'en')).toEqual({ name: 'Boat Noodles', local: 'ก๋วยเตี๋ยวเรือ' });
	expect(nameOf(noodles, 'es')).toEqual({ name: 'Boat Noodles', local: 'ก๋วยเตี๋ยวเรือ' });
	expect(nameOf(noodles, 'th')).toEqual({ name: 'ก๋วยเตี๋ยวเรือ', local: '' });
	expect(nameOf({ name: 'Joe’s' }, 'th')).toEqual({ name: 'Joe’s', local: '' });
	expect(nameOf({ ref: '304' }, 'en')).toEqual({ name: '304', local: '' });
	expect(nameOf({}, 'en')).toEqual({ name: '', local: '' });
});

test('the kind is the closest word there is', () => {
	expect(kindOf('poi', noodles)).toBe('restaurant');
	expect(kindOf('poi', { class: 'place_of_worship', subclass: 'buddhist' })).toBe('temple');
	expect(kindOf('poi', { class: 'shop', subclass: 'candles' })).toBe('shop');
	expect(kindOf('poi', { class: 'zeppelin_mast' })).toBe('place');
	expect(kindOf('transportation_name', { class: 'motorway' })).toBe('highway');
	expect(kindOf('transportation_name', { class: 'tertiary' })).toBe('street');
	expect(kindOf('place', { class: 'neighbourhood' })).toBe('district');
});

test('every kind has a word in every language, and no word is left over', () => {
	const source = readFileSync(new URL('./streetThings.ts', import.meta.url), 'utf8');
	const kinds = new Set([...source.matchAll(/^const (?:KINDS|AREAS|STREETS)[\s\S]*?^};|^const STREETS.*$/gm)].flatMap(([table]) => [...table.matchAll(/: '(\w+)'/g)].map(([, kind]) => kind)));
	for (const one of ['street', 'area', 'airport', 'mountain', 'water', 'park', 'place']) kinds.add(one);
	for (const language of ['en', 'es', 'th']) {
		const words = JSON.parse(readFileSync(new URL(`../../../i18n/locales/${language}.json`, import.meta.url), 'utf8')).street_map.kinds;
		expect(Object.keys(words).sort()).toEqual([...kinds].sort());
	}
});

test('a street is as far away as its nearest stretch, not its nearest corner', () => {
	const flat = ([x, y]: [number, number]) => ({ x, y });
	const street = { type: 'LineString' as const, coordinates: [[0, 0], [100, 0]] };
	expect(distanceTo(street, { x: 50, y: 8 }, flat)).toBe(8);
	expect(distanceTo(street, { x: 103, y: 4 }, flat)).toBe(5);
	expect(distanceTo({ type: 'MultiLineString', coordinates: [[[0, 90], [100, 90]], street.coordinates] }, { x: 10, y: 3 }, flat)).toBe(3);
});

test('other maps get the name, and a phone its own map app', () => {
	const shop = { latitude: 13.7563, longitude: 100.5018, zoom: 17.4, name: 'Joe’s (Bar) & Grill' };
	const ids = (agent: string, inApp = false) => elsewhere(shop, agent, inApp).map(({ id }) => id);
	expect(ids('X11; Linux x86_64')).toEqual(['google', 'osm']);
	expect(ids('iPhone')).toEqual(['google', 'osm', 'apple']);
	expect(ids('Linux; Android 14')).toEqual(['google', 'osm', 'phone']);
	expect(ids('Linux; Android 14', true)).toEqual(['google', 'osm']);
	for (const { href } of elsewhere(shop, 'Android iPhone', false)) expect(new URL(href).href).toContain('13.7563');
	expect(elsewhere(shop, 'Android', false)[0].href).toBe('https://www.google.com/maps/search/Joe%E2%80%99s%20(Bar)%20%26%20Grill/@13.756300,100.501800,17z');
	expect(elsewhere({ ...shop, name: '' }, '', false)[0].href).toBe('https://www.google.com/maps/search/?api=1&query=13.756300%2C100.501800');
});

test('far out a name stands there once, and the painted mountains are not fetched', () => {
	const both = ['concat', ['get', 'name:latin'], ['get', 'name:nonlatin']];
	const country = { id: 'country', type: 'symbol', source: 'map', layout: { 'text-field': both, 'text-size': 12 } };
	const shop = { ...country, id: 'shop', minzoom: 15 }, number = { ...country, id: 'number', layout: { 'text-field': ['get', 'ref'] } };
	const style = lighter({ version: 8, sources: { map: { type: 'vector' }, relief: { type: 'raster' } }, layers: [{ id: 'relief', type: 'raster', source: 'relief' }, country, shop, number] } as never, 'th');
	expect(Object.keys(style.sources)).toEqual(['map']);
	expect(style.layers.map(({ id }) => id)).toEqual(['country', 'shop', 'number']);
	expect(style.layers.slice(1)).toEqual([shop, number] as never);
	const [step, , once, from, close] = (style.layers[0] as unknown as { layout: { 'text-field': unknown[] } }).layout['text-field'];
	expect([step, from, close]).toEqual(['step', 8, both]);
	expect(once).toEqual(['coalesce', ['get', 'name:th'], ['get', 'name:en'], ['get', 'name_en'], ['get', 'name:latin'], ['get', 'name']]);
});
