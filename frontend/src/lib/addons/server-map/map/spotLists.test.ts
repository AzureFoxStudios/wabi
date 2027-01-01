import { expect, test } from 'bun:test';
import { asLine, farWords, lengthOf, metresBetween, moved, normalizeLists, spotsOf, withSpot } from './spotLists';

const pin = (id: string, latitude = 0, longitude = 0) => ({ id, name: id, latitude, longitude, height: 0 });
const pins = [pin('a'), pin('b'), pin('c')];

test('a list keeps its order, and passes over a spot that is gone', () => {
	const list = { id: 'l', name: 'Lunch', pins: ['c', 'gone', 'a'] };
	expect(spotsOf(list, pins).map(({ id }) => id)).toEqual(['c', 'a']);
	// The one that is gone keeps its place, for when it comes back.
	expect(moved(list, 'a', -1, pins).pins).toEqual(['a', 'gone', 'c']);
	expect(moved(list, 'a', 1, pins)).toBe(list);
	expect(moved(list, 'gone', 1, pins)).toBe(list);
});

test('a full list forgets the spots that are gone, not the new one', () => {
	const gone = Array.from({ length: 99 }, (_unused, n) => `gone-${n}`);
	expect(withSpot({ id: 'l', name: 'L', pins: ['a', ...gone] }, 'b', pins).pins).toEqual(['a', 'b']);
	expect(withSpot({ id: 'l', name: 'L', pins: ['a', 'gone'] }, 'a', pins).pins).toEqual(['gone', 'a']);
});

test('whatever lies in the storage, only lists come out', () => {
	expect(normalizeLists(null)).toEqual([]);
	expect(normalizeLists([null, { id: 1 }, { id: 'l', name: 'Lunch', pins: ['a', 'a', 3] }])).toEqual([{ id: 'l', name: 'Lunch', pins: ['a'] }]);
});

test('it measures over the ground', () => {
	const bangkok = { latitude: 13.7563, longitude: 100.5018 }, chiangMai = { latitude: 18.7883, longitude: 98.9853 };
	expect(Math.round(metresBetween(bangkok, chiangMai) / 1000)).toBe(582);
	expect(lengthOf([bangkok, chiangMai, bangkok])).toBeCloseTo(2 * metresBetween(bangkok, chiangMai));
	expect(lengthOf([bangkok])).toBe(0);
	// Fiji and Samoa are neighbours.
	expect(metresBetween({ latitude: -17, longitude: 179 }, { latitude: -17, longitude: -179 })).toBeLessThan(220_000);
	expect(asLine([{ latitude: -17, longitude: 179 }, { latitude: -14, longitude: -172 }, { latitude: -17, longitude: 179 }]).map(([longitude]) => longitude)).toEqual([179, 188, 179]);
});

test('it says how far as people do', () => {
	expect([7.4, 847, 996, 1234, 99_960, 583_210].map((metres) => farWords(metres, 'en'))).toEqual(['7 m', '850 m', '1 km', '1.2 km', '100 km', '583 km']);
	expect(farWords(1234, 'es')).toBe('1,2 km');
});
