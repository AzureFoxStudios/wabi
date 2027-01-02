import { beforeEach, expect, test } from 'bun:test';
import { askedStart, forgetStart, loadedAnew } from './askedStart';

beforeEach(loadedAnew);
const tab = () => {
	const kept = new Map<string, string>();
	const shelf = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value), removeItem: (key: string) => void kept.delete(key) };
	return () => shelf;
};
test('the same start asked for again keeps its number, also after the page was loaded anew, until it worked', () => {
	const shelf = tab(), start = () => askedStart('anna', 'deck', 'garden', 'slides', shelf), first = start();
	expect(start()).toBe(first);
	loadedAnew();
	expect(start()).toBe(first);
	forgetStart('anna', 'deck', shelf);
	expect(start()).not.toBe(first);
});
test('another account, deck, channel or version is a presentation of its own', () => {
	const shelf = tab(), first = askedStart('anna', 'deck', 'garden', 'slides', shelf);
	for (const [who, deck, channel, slides] of [['ben', 'deck', 'garden', 'slides'], ['anna', 'other', 'garden', 'slides'], ['anna', 'deck', 'news', 'slides'], ['anna', 'deck', 'garden', 'slideS']]) expect(askedStart(who, deck, channel, slides, shelf)).not.toBe(first);
});
test('a browser that keeps nothing still knows it until the page is loaded anew', () => {
	const blocked = () => { throw new Error('blocked'); };
	const first = askedStart('anna', 'deck', '', 'slides', blocked);
	expect(askedStart('anna', 'deck', '', 'slides', blocked)).toBe(first);
	forgetStart('anna', 'deck', blocked);
	expect(askedStart('anna', 'deck', '', 'slides', blocked)).not.toBe(first);
});
