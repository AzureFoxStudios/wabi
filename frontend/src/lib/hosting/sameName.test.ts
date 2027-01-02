import { expect, test } from 'bun:test';
import { namedLike } from './sameName';

test('a place with a name from the list is noticed, also when it is written a little differently', () => {
	const list = [
		{ url: 'http://127.0.0.1:20222', effectiveName: 'Book club' },
		{ url: 'https://wabi.example', effectiveName: 'Home', launchPageBranding: { brandName: 'The Garden' } }
	];
	for (const name of ['Book club', ' book  CLUB', 'Book\u200b club', 'the garden', 'home']) expect(namedLike(list, name, 'http://127.0.0.1:20111')).toBe(true);
	expect(namedLike(list, 'Book clubs', 'http://127.0.0.1:20111')).toBe(false);
	// The place itself is no other one.
	expect(namedLike(list, 'Book club', 'http://127.0.0.1:20222')).toBe(false);
});
