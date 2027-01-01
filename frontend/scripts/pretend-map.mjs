// A small town that does not exist, served as the street map, for the browser checks. It has the layers
// the real one has, so what a tap finds there it finds here, and no check needs the internet.
const MAP_HOST = /^https:\/\/tiles\.openfreemap\.org\//;
const CENTRE = [100.5018, 13.7563];
const beside = (east, north) => [CENTRE[0] + east / 108_000, CENTRE[1] + north / 110_574];

export const TOWN = {
	noodles: { at: CENTRE, name: 'ก๋วยเตี๋ยวเรือ', english: 'Boat Noodles' },
	station: { at: beside(0, 130), name: 'Old Station' },
	street: { from: beside(-400, -60), to: beside(400, -60), name: 'Canal Road' }
};

// ---- the few lines of protobuf a map tile and its letters need ----
const varint = (n) => { const out = []; do { out.push((n % 128) + (n >= 128 ? 128 : 0)); n = Math.floor(n / 128); } while (n); return out; };
const number = (field, n) => [...varint(field * 8), ...varint(n)];
const bytes = (field, all) => [...varint(field * 8 + 2), ...varint(all.length), ...all];
const words = (field, text) => bytes(field, [...Buffer.from(text)]);
const packed = (field, all) => bytes(field, all.flatMap(varint));
const zigzag = (n) => (n < 0 ? -n * 2 - 1 : n * 2);

const EXTENT = 4096;
function inTile([longitude, latitude], { z, x, y }) {
	const side = 2 ** z, sine = Math.sin(latitude * Math.PI / 180);
	return [((longitude + 180) / 360 * side - x) * EXTENT, ((0.5 - Math.log((1 + sine) / (1 - sine)) / (4 * Math.PI)) * side - y) * EXTENT].map(Math.round);
}
const inside = ([x, y]) => x >= 0 && y >= 0 && x < EXTENT && y < EXTENT;

function layer(name, features, tile) {
	const keys = [], values = [];
	const index = (list, one) => { const at = list.indexOf(one); return at < 0 ? list.push(one) - 1 : at; };
	const drawn = features.map(({ at, line, ...properties }) => ({ points: (line ?? [at]).map((one) => inTile(one, tile)), line: !!line, properties })).filter(({ points }) => points.some(inside));
	if (!drawn.length) return [];
	const body = drawn.flatMap(({ points, line, properties }) => {
		const tags = Object.entries(properties).flatMap(([key, value]) => [index(keys, key), index(values, value)]);
		const moves = points.map(([x, y], n) => [x - (points[n - 1]?.[0] ?? 0), y - (points[n - 1]?.[1] ?? 0)].map(zigzag));
		const geometry = [9, ...moves[0], ...(line ? [(moves.length - 1) * 8 + 2, ...moves.slice(1).flat()] : [])];
		return bytes(2, [...packed(2, tags), ...number(3, line ? 2 : 1), ...packed(4, geometry)]);
	});
	return bytes(3, [...number(15, 2), ...words(1, name), ...body, ...keys.flatMap((key) => words(3, key)), ...values.flatMap((value) => bytes(4, words(1, value))), ...number(5, EXTENT)]);
}

const tileOf = (tile) => Buffer.from([
	...layer('place', [{ at: beside(0, 600), name: 'Pretendton', class: 'town' }], tile),
	...(tile.z < 12 ? [] : layer('poi', [
		{ at: TOWN.noodles.at, name: TOWN.noodles.name, 'name:en': TOWN.noodles.english, class: 'restaurant', subclass: 'restaurant' },
		{ at: TOWN.station.at, name: TOWN.station.name, class: 'railway', subclass: 'station' }
	], tile)),
	...(tile.z < 10 ? [] : layer('transportation_name', [{ line: [TOWN.street.from, CENTRE.map((one, n) => (n ? TOWN.street.from[1] : one)), TOWN.street.to], name: TOWN.street.name, class: 'tertiary' }], tile))
]);

/** Every letter is the same small box: enough for a label to be somewhere. */
const letters = (range) => {
	const [first, last] = range.split('-').map(Number);
	const box = Array.from({ length: 16 * 20 }, () => 220);
	const all = Array.from({ length: last - first + 1 }, (_unused, n) => bytes(3, [...number(1, first + n), ...bytes(2, box), ...number(3, 10), ...number(4, 14), ...number(5, 1), ...number(6, zigzag(-10)), ...number(7, 12)])).flat();
	return Buffer.from(bytes(1, [...words(1, 'Noto Sans Regular'), ...words(2, range), ...all]));
};

const label = (id, sourceLayer, more = {}, layout = {}) => ({ id, type: 'symbol', source: 'openmaptiles', 'source-layer': sourceLayer, ...more, layout: { 'text-field': ['coalesce', ['get', 'name:en'], ['get', 'name']], 'text-font': ['Noto Sans Regular'], 'text-size': 13, ...layout }, paint: { 'text-color': '#333333' } });
/** As with the real one, where the pieces lie stands in a file of its own. */
const PLANET = { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/pretend/{z}/{x}/{y}.pbf'], maxzoom: 14, attribution: '<a href="https://openfreemap.org">OpenFreeMap</a> <a href="https://www.openmaptiles.org/">&copy; OpenMapTiles</a> Data from <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' };
const DOT = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const STYLE = {
	version: 8, glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
	sources: { relief: { type: 'raster', tiles: ['https://tiles.openfreemap.org/natural_earth/{z}/{x}/{y}.png'], tileSize: 256 }, openmaptiles: { type: 'vector', url: 'https://tiles.openfreemap.org/planet' } },
	sprite: 'https://tiles.openfreemap.org/sprites/pretend',
	layers: [
		{ id: 'background', type: 'background', paint: { 'background-color': '#eeeeee' } },
		{ id: 'relief', type: 'raster', source: 'relief' },
		{ id: 'street', type: 'line', source: 'openmaptiles', 'source-layer': 'transportation_name', paint: { 'line-color': '#ffcc66', 'line-width': 8 } },
		label('street-name', 'transportation_name', { minzoom: 13 }, { 'symbol-placement': 'line' }),
		label('poi', 'poi', { minzoom: 14 }),
		label('town', 'place', { maxzoom: 15 })
	]
};

/** Serves the town to everything that is open in `context`. `line.broken = true` cuts it off, a pattern only the addresses it fits. `asked` has every address. */
export async function pretendMap(context) {
	const line = { broken: false, asked: [] };
	await context.route(MAP_HOST, (route) => {
		const address = decodeURIComponent(route.request().url());
		line.asked.push(address);
		if (line.broken instanceof RegExp ? line.broken.test(address) : line.broken) return route.abort('internetdisconnected');
		const headers = { 'access-control-allow-origin': '*' };
		if (address.includes('/styles/')) return route.fulfill({ headers, json: STYLE });
		if (address.endsWith('/planet')) return route.fulfill({ headers, json: PLANET });
		if (address.includes('/sprites/')) return route.fulfill(address.endsWith('.json') ? { headers, json: { dot: { x: 0, y: 0, width: 1, height: 1, pixelRatio: 1 } } } : { headers, contentType: 'image/png', body: DOT });
		const tile = /\/pretend\/(\d+)\/(\d+)\/(\d+)\.pbf/.exec(address);
		if (tile) return route.fulfill({ headers, contentType: 'application/x-protobuf', body: tileOf({ z: +tile[1], x: +tile[2], y: +tile[3] }) });
		const range = /(\d+-\d+)\.pbf/.exec(address);
		if (range) return route.fulfill({ headers, contentType: 'application/x-protobuf', body: letters(range[1]) });
		return route.fulfill({ status: 404, headers });
	});
	return line;
}
