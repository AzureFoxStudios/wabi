import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { elsewhere, searchElsewhere } from './elsewhere';
import { lighter } from './streetStyle';
import { roadColour, LOOKS } from './streetLook';
import { ALSO, listsNamed, namesHere, pinsNamed, plain } from './streetSearch';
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

test('a search elsewhere takes the words along, and the place only to a kilometre', () => {
	expect(searchElsewhere('som tam & co', { latitude: 13.756331, longitude: 100.501765 }).map(({ href }) => href)).toEqual([
		'https://www.google.com/maps/search/som%20tam%20%26%20co/@13.76,100.50,14z',
		'https://www.openstreetmap.org/search?query=som%20tam%20%26%20co#map=14/13.76/100.50'
	]);
	expect(searchElsewhere('a/b', null)[0].href).toBe('https://www.google.com/maps/search/a%2Fb');
});

const CENTRE = { lng: 100.5, lat: 13.75 };
const town = (layers: Record<string, unknown[]>) => ({
	getStyle: () => ({ sources: { relief: { type: 'raster' }, streets: { type: 'vector' } } }),
	getCenter: () => ({ wrap: () => CENTRE }),
	querySourceFeatures: (_source: string, { sourceLayer }: { sourceLayer: string }) => layers[sourceLayer] ?? []
}) as never;
const at = (east: number, properties: object) => ({ properties, geometry: { type: 'Point', coordinates: [CENTRE.lng + east, CENTRE.lat] } });
const words = (kind: string) => (kind === 'cafe' ? ['Café', 'coffee', 'espresso'] : [kind]);

test('the names on the map are found without accents, in both writings, the closest first', () => {
	const map = town({ poi: [
		at(0.004, { class: 'cafe', name: 'Café Far' }), at(0.001, { class: 'cafe', name: 'Café Near' }), at(0.002, noodles),
		// The same shop, in two pieces of the map.
		at(0.001, { class: 'cafe', name: 'Café Near' })
	] });
	const names = (query: string) => namesHere(map, query, 'en', words).map(({ name }) => name);
	expect(names('cafe')).toEqual(['Café Near', 'Café Far']);
	expect(names('ก๋วยเตี๋ยว')).toEqual(['Boat Noodles']);
	expect(names('กวยเตียว')).toEqual(['Boat Noodles']);
	expect(names('COFFEE')).toEqual(['Café Near', 'Café Far']);
	// By what it is, the closest comes first, also before one that has the word in its name.
	expect(namesHere(town({ poi: [at(0.004, { class: 'restaurant', name: 'Coffee Kitchen' }), at(0.003, { class: 'cafe', name: 'Coffee World' }), at(0.001, { class: 'cafe', name: 'Joe’s' })] }), 'coffee', 'en', words).map(({ name }) => name)).toEqual(['Joe’s', 'Coffee World', 'Coffee Kitchen']);
	// "f" stands in "coffee" too, and would list every shop there is.
	expect(names('f')).toEqual(['Café Near', 'Café Far']);
	expect(names('z')).toEqual([]);
	expect(names(' ')).toEqual([]);
});

test('a street in many pieces is one street, at the spot of it that is closest', () => {
	const street = (from: number, to: number) => ({ properties: { class: 'tertiary', name: 'Canal Road' }, geometry: { type: 'LineString', coordinates: [[CENTRE.lng + from, CENTRE.lat], [CENTRE.lng + to, CENTRE.lat]] } });
	const found = namesHere(town({ transportation_name: [street(0.03, 0.02), street(0.02, 0.001)] }), 'canal', 'en', words);
	expect(found).toHaveLength(1);
	expect(found[0].longitude).toBeCloseTo(CENTRE.lng + 0.001);
	expect(found[0].kind).toBe('street');
});

test('own spots and lists are found by name, a list also by what is in it', () => {
	const pins = [['a', 'Joe’s Café'], ['b', 'Café'], ['c', 'Pier']].map(([id, name]) => ({ id, name, latitude: 0, longitude: 0, height: 0 }));
	expect(pinsNamed('cafe', pins).map(({ id }) => id)).toEqual(['b', 'a']);
	const lists = [{ id: '1', name: 'Saturday', pins: ['c', 'gone'] }, { id: '2', name: 'Pier trips', pins: [] }];
	expect(listsNamed('pier', lists, pins).map(({ id }) => id)).toEqual(['2', '1']);
	expect(plain(' ÉCLAIR ')).toBe('eclair');
});

test('the other words for a kind stand in every language', () => {
	for (const language of ['en', 'es', 'th']) {
		const also = JSON.parse(readFileSync(new URL(`../../../i18n/locales/${language}.json`, import.meta.url), 'utf8')).street_map.also;
		expect(Object.keys(also).sort()).toEqual([...ALSO].sort());
	}
});

test('big roads look different from small ones, in every style', () => {
	for (const look of Object.values(LOOKS)) {
		const seen = ['road_motorway', 'bridge_trunk_primary', 'road_minor', 'road_motorway_casing', 'road_major_rail'].map((id) => roadColour(id, look));
		expect(new Set(seen).size).toBe(5);
		expect(roadColour('road_secondary_tertiary', look)).toBe(look.major);
		expect(roadColour('tunnel_motorway_link', look)).toBe(look.highway);
	}
});
