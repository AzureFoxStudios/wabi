import { expect, test } from 'bun:test';
import { normalizePlaceRecord } from './placeNormalization';
import { matchingPlaces } from './placeMatches';

test('map searches rank names, ids, aliases and more specific results before taking the first page', () => {
	const places = [
		...Array.from({ length: 16 }, (_, i) => normalizePlaceRecord({ id: 'annex-' + i, name: 'Atrium annex ' + i })!),
		normalizePlaceRecord({ id: 'west', name: 'Gate', aliases: ['atrium'], building: 'Tower', floor: '3' })!,
		normalizePlaceRecord({ id: 'east', name: 'Atrium', tags: ['ประชุม'] })!
	];
	expect(matchingPlaces(places, ' ATRIUM ', 3).map(p => p.id)).toEqual(['east', 'west', 'annex-0']);
	expect(matchingPlaces(places, 'Tower 3').map(p => p.id)).toEqual(['west']);
	expect(matchingPlaces(places, 'ประชุม').map(p => p.id)).toEqual(['east']);
	expect(matchingPlaces(places, 'tower', 2, false)).toEqual([]);
	expect(matchingPlaces(places, '')).toBe(places);
});
