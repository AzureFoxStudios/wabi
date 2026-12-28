import { expect, test } from 'bun:test';
import { longEnough, marked, searchPath } from './projectSearch';

test('the address holds only what was chosen', () => {
	expect(searchPath(' teal shed ', '', 'any', false, 0)).toBe('search?q=teal+shed');
	const path = new URLSearchParams(searchPath('a&b', 'file', 'week', true, 8 * 86_400_000).slice('search?'.length));
	expect(Object.fromEntries(path)).toEqual({ q: 'a&b', kind: 'file', sinceMicros: String(86_400_000_000), everywhere: 'true' });
});

test('found words are marked as text, whatever they contain', () => {
	expect(marked('The Teal shed', 'teal SHED')).toEqual([{ text: 'The ', hit: false }, { text: 'Teal', hit: true }, { text: ' ', hit: false }, { text: 'shed', hit: true }]);
	expect(marked('<b>1+1</b>', '1+1')).toEqual([{ text: '<b>', hit: false }, { text: '1+1', hit: true }, { text: '</b>', hit: false }]);
	expect(marked('ห้องครัวใหม่', 'ครัว').some((part) => part.hit && part.text === 'ครัว')).toBe(true);
	expect(marked('', 'x')).toEqual([]);
});

test('one letter is not a search', () => {
	expect([longEnough('a'), longEnough('a b'), longEnough('ครัว'), longEnough('  ')]).toEqual([false, true, true, false]);
});
