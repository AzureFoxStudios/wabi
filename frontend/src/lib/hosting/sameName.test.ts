import { expect, test } from 'bun:test';
import { namedLike } from './sameName';

test('a place with a name from the list is noticed, also when it is written a little differently', () => {
	const list = [
		{ url: 'http://127.0.0.1:20222', effectiveName: 'Book club' },
		{ url: 'https://wabi.example', effectiveName: 'Home', launchPageBranding: { brandName: 'The Garden' } }
	];
	for (const name of ['Book club', ' book  CLUB', 'Book\u200b club', 'the garden', 'home']) expect(namedLike(list, name, 'http://127.0.0.1:20111')).toBe(true);
	// Written with letters that only look the same: Cyrillic, Greek, a digit, an accent.
	for (const name of ['Вооk сlub', 'Bοοk club', 'B00k c1ub', 'BOOK CIUB', 'Bóok club', 'Тhe Gаrdеn']) expect(namedLike(list, name, 'http://127.0.0.1:20111')).toBe(true);
	// Names in another script stay themselves.
	const others = [{ url: 'https://a.example', effectiveName: 'Ваня' }, { url: 'https://b.example', effectiveName: 'ที่นี่' }, { url: 'https://c.example', effectiveName: 'Νίκος' }];
	for (const name of ['ВАНЯ', 'ที่นี่', 'ΝΊΚΟΣ'.toLocaleLowerCase()]) expect(namedLike(others, name, 'http://127.0.0.1:20111')).toBe(true);
	for (const name of ['Таня', 'ที่นั่น', 'Νίκη']) expect(namedLike(others, name, 'http://127.0.0.1:20111')).toBe(false);
	expect(namedLike(list, 'Book clubs', 'http://127.0.0.1:20111')).toBe(false);
	// The place itself is no other one.
	expect(namedLike(list, 'Book club', 'http://127.0.0.1:20222')).toBe(false);
});
