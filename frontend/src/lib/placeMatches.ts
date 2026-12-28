import type { PlaceRecord } from './placeRegistry';
import { matchRank, ranked } from './suggestions/matching';

/** Rank before the compact map or an @place provider truncates the registry.
 * Keep diacritics, non-Latin names and previous multi-field searches working. */
export function matchingPlaces(places: PlaceRecord[], value: string, limit = Infinity, includeDescription = true) {
	const query = value.trim().toLowerCase();
	if (!query) return places.length > limit ? places.slice(0, limit) : places;
	return ranked(places, place => {
		const fields = [place.name, place.slug, place.id];
		if (includeDescription) fields.push(place.building || '', place.floor || '', place.description || '');
		fields.push(...place.aliases, ...place.tags);
		const words = fields.map(word => word.toLowerCase());
		if (words[0] === query) return 0;
		const rank = matchRank(query, words);
		if (Number.isFinite(rank)) return 1 + rank;
		return includeDescription && words.join(' ').includes(query) ? 4 : Infinity;
	}, limit);
}
