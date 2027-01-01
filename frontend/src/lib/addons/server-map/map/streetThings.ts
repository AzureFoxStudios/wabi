/** What somebody tapped on the street map, read from the map that is already on the screen. Nobody is asked. */
import type { Map as VectorMap, MapGeoJSONFeature } from 'maplibre-gl';

type Properties = Record<string, unknown>;
export interface StreetThing {
	latitude: number;
	longitude: number;
	/** In the person's language where the map has it, and as the sign at the door says it if that is different. */
	name: string;
	local: string;
	/** One of the kinds that have a word in the locale files. Empty for a spot with nothing on it. */
	kind: string;
	/** The street beside it. */
	near: string;
}

/** What the map calls a place → our word for it. First its own kind, then the group the map puts it in. */
const KINDS: Record<string, string> = {
	restaurant: 'restaurant', food_court: 'restaurant', fast_food: 'fast_food', cafe: 'cafe', tea: 'cafe', coffee: 'cafe',
	bar: 'bar', pub: 'bar', beer: 'bar', biergarten: 'bar', nightclub: 'bar', alcohol: 'shop', alcohol_shop: 'shop',
	bakery: 'bakery', ice_cream: 'ice_cream', convenience: 'convenience', supermarket: 'supermarket', grocery: 'supermarket',
	marketplace: 'market', greengrocer: 'market', mall: 'mall', department_store: 'mall', clothes: 'clothes', clothing_store: 'clothes', shoes: 'clothes',
	hairdresser: 'hairdresser', beauty: 'hairdresser', laundry: 'laundry', dry_cleaning: 'laundry',
	pharmacy: 'pharmacy', chemist: 'pharmacy', hospital: 'hospital', clinic: 'doctor', doctors: 'doctor', dentist: 'dentist', veterinary: 'vet',
	bank: 'bank', atm: 'atm', fuel: 'fuel', charging_station: 'charging', parking: 'parking', motorcycle_parking: 'parking', bicycle_parking: 'parking',
	car_repair: 'repair', motorcycle_repair: 'repair', car: 'vehicles', motorcycle: 'vehicles', bicycle: 'bicycle', bicycle_rental: 'bicycle',
	bus: 'bus_stop', bus_stop: 'bus_stop', bus_station: 'bus_station', station: 'station', halt: 'station', railway: 'station',
	subway: 'subway', subway_entrance: 'subway', tram_stop: 'tram', ferry_terminal: 'ferry', taxi: 'taxi', airport: 'airport', aerodrome: 'airport',
	hotel: 'hotel', hostel: 'hotel', guest_house: 'hotel', motel: 'hotel', bed_and_breakfast: 'hotel', chalet: 'hotel', lodging: 'hotel', camp_site: 'camp', campsite: 'camp',
	school: 'school', kindergarten: 'school', university: 'university', college: 'university', library: 'library',
	museum: 'museum', gallery: 'museum', art_gallery: 'museum', cinema: 'cinema', theatre: 'theatre', attraction: 'sight', monument: 'sight', castle: 'sight', ruins: 'sight', artwork: 'sight', zoo: 'zoo',
	viewpoint: 'viewpoint', park: 'park', garden: 'park', playground: 'playground', stadium: 'sports', sports_centre: 'sports', pitch: 'sports', fitness_centre: 'sports', golf: 'sports', golf_course: 'sports',
	swimming_pool: 'pool', swimming: 'pool', beach: 'beach',
	buddhist: 'temple', hindu: 'temple', taoist: 'temple', shinto: 'temple', muslim: 'mosque', christian: 'church', jewish: 'synagogue', place_of_worship: 'worship', cemetery: 'cemetery', grave_yard: 'cemetery',
	police: 'police', fire_station: 'fire_station', post_office: 'post', post: 'post', townhall: 'town_hall', town_hall: 'town_hall', embassy: 'embassy',
	toilets: 'toilet', drinking_water: 'water_tap', office: 'office', shop: 'shop'
};
const AREAS: Record<string, string> = {
	continent: 'continent', country: 'country', state: 'region', province: 'region', city: 'city', town: 'town', village: 'village', hamlet: 'village', isolated_dwelling: 'village',
	borough: 'district', suburb: 'district', quarter: 'district', neighbourhood: 'district', island: 'island', islet: 'island'
};
const STREETS: Record<string, string> = { motorway: 'highway', trunk: 'highway', path: 'path', track: 'path', rail: 'railway', transit: 'railway', ferry: 'ferry' };

const word = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

export function kindOf(layer: string, { class: group, subclass }: Properties): string {
	if (layer === 'transportation_name') return STREETS[word(group)] ?? 'street';
	if (layer === 'place') return AREAS[word(group)] ?? 'area';
	if (layer === 'aerodrome_label') return 'airport';
	if (layer === 'mountain_peak') return 'mountain';
	if (layer === 'water_name' || layer === 'waterway') return 'water';
	if (layer === 'park') return 'park';
	return KINDS[word(subclass)] ?? KINDS[word(group)] ?? 'place';
}

export function nameOf(properties: Properties, language: string): { name: string; local: string } {
	const sign = word(properties.name);
	const mine = word(properties[`name:${language}`]);
	// English reads for more people than letters they don't know; whoever reads Thai gets the sign itself.
	const name = mine || (language === 'th' ? '' : word(properties['name:en']) || word(properties['name:latin'])) || sign || word(properties.ref);
	return { name, local: sign !== name ? sign : '' };
}

export interface At { x: number; y: number }
/** How far a point is from a line, or from the nearest of several, as they lie on the screen. */
export function distanceTo(geometry: MapGeoJSONFeature['geometry'], from: At, onScreen: (place: [number, number]) => At): number {
	if (geometry.type === 'MultiLineString') return Math.min(...geometry.coordinates.map((coordinates) => distanceTo({ type: 'LineString', coordinates }, from, onScreen)));
	if (geometry.type === 'Point') { const at = onScreen(geometry.coordinates as [number, number]); return Math.hypot(at.x - from.x, at.y - from.y); }
	if (geometry.type !== 'LineString') return Infinity;
	let least = Infinity, before: At | null = null;
	for (const place of geometry.coordinates) {
		const at = onScreen(place as [number, number]);
		if (before) {
			const [dx, dy] = [at.x - before.x, at.y - before.y];
			const along = Math.max(0, Math.min(1, ((from.x - before.x) * dx + (from.y - before.y) * dy) / (dx * dx + dy * dy || 1)));
			least = Math.min(least, Math.hypot(before.x + along * dx - from.x, before.y + along * dy - from.y));
		}
		before = at;
	}
	return least;
}

/** Labels that stand for the thing itself. A name of a street or a town gives way to them. */
const THINGS = new Set(['poi', 'aerodrome_label', 'mountain_peak']);
const SHOP_ZOOM = 16;
/** What still counts as beside a street: so many pixels, and so many metres on the ground. */
const BESIDE = { pixels: 160, metres: 150 };

export function thingAt(map: VectorMap, at: At, reach: number, language: string): StreetThing {
	const { lng, lat } = map.unproject([at.x, at.y]).wrap();
	const spot: StreetThing = { latitude: lat, longitude: lng, name: '', local: '', kind: '', near: '' };
	const style = map.getStyle();
	const source = Object.entries(style?.sources ?? {}).find(([, { type }]) => type === 'vector')?.[0];
	if (!source) return spot;
	const onScreen = (place: [number, number]): At => map.project(place);
	const named = (layer: string, { properties }: MapGeoJSONFeature) => {
		const kind = kindOf(layer, properties);
		// The pavement of a road has the road's name: then it is the road.
		const road = kind === 'path' && streets.find((one) => one.properties.name === properties.name && kindOf(layer, one.properties) !== 'path');
		return { ...nameOf(properties, language), kind: road ? kindOf(layer, road.properties) : kind };
	};
	const nearest = <T extends { geometry: MapGeoJSONFeature['geometry'] }>(all: T[], within: number): T | undefined => {
		let best: T | undefined, least = within;
		for (const one of all) { const far = distanceTo(one.geometry, at, onScreen); if (far <= least) { least = far; best = one; } }
		return best;
	};

	const symbols = style.layers.filter(({ type, id }) => type === 'symbol' && !id.startsWith('wabi-')).map(({ id }) => id);
	const labels = map.queryRenderedFeatures([[at.x - reach, at.y - reach], [at.x + reach, at.y + reach]], { layers: symbols })
		.filter(({ sourceLayer, properties }) => sourceLayer && nameOf(properties, language).name);
	const streets = map.querySourceFeatures(source, { sourceLayer: 'transportation_name' }).filter(({ properties }) => word(properties.name) || word(properties.ref));
	const metresPerPixel = 78_271.5 * Math.cos(lat * Math.PI / 180) / 2 ** map.getZoom();
	const street = nearest(streets, Math.min(BESIDE.pixels, BESIDE.metres / metresPerPixel));
	if (street) spot.near = nameOf(street.properties, language).name;

	// A shop's label can be far wider than the shop: whatever label was hit counts, the closest first.
	const shops = labels.filter(({ sourceLayer }) => THINGS.has(sourceLayer!));
	let thing = nearest(shops, Infinity);
	// Shops the map left out because others stand in front of them.
	if (!thing && map.getZoom() >= SHOP_ZOOM) thing = nearest(map.querySourceFeatures(source, { sourceLayer: 'poi' }).filter(({ properties }) => nameOf(properties, language).name), reach) as MapGeoJSONFeature | undefined;
	if (thing?.geometry.type === 'Point') {
		const [longitude, latitude] = thing.geometry.coordinates;
		return { ...spot, longitude, latitude, ...named(thing.sourceLayer ?? 'poi', thing) };
	}
	// A town's name stands for the town; a street stays where the finger was.
	const area = labels.find(({ sourceLayer }) => sourceLayer === 'place' || sourceLayer === 'water_name');
	if (area) return { ...spot, ...named(area.sourceLayer!, area), near: '' };
	const label = labels.find(({ sourceLayer }) => sourceLayer === 'transportation_name' || sourceLayer === 'waterway');
	if (label) return { ...spot, ...named(label.sourceLayer!, label), near: '' };
	const under = nearest(streets, reach);
	return under ? { ...spot, ...named('transportation_name', under as MapGeoJSONFeature), near: '' } : spot;
}
