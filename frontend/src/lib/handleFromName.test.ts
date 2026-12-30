import { expect, test } from 'bun:test';
import { HANDLE_RULE, cleanHandle, handleFromName, spareHandle } from './handleFromName';

test('an ordinary name becomes an @name the server accepts', () => {
	for (const [name, handle] of [
		['Mia', 'mia'], ['  Mia Berg ', 'miaberg'], ['María José', 'mariajose'], ['Jürgen Groß', 'jurgengross'],
		['Søren Kjær', 'sorenkjaer'], ['Łukasz', 'lukasz'], ['Iğdır', 'igdir'], ['İpek', 'ipek'], ['mia_b', 'mia_b'],
		['Ｍｉａ', 'mia'], ['2 Fast', 'fast'], ['@mia', 'mia'], ['Zoë 🦊', 'zoe']
	]) {
		expect(handleFromName(name), name).toBe(handle);
		expect(handleFromName(name)).toMatch(HANDLE_RULE);
	}
});

test('a name that leaves nothing says so instead of making something up', () => {
	for (const name of ['', '   ', 'สมชาย', 'محمد', '李', 'J', '42', '🦊', '___']) expect(handleFromName(name), name).toBe('');
});

test('a very long name is cut, not refused', () => {
	expect(handleFromName('a'.repeat(80))).toBe('a'.repeat(32));
	expect(handleFromName('ß'.repeat(80))).toHaveLength(32);
});

test('a spare @name is one the server accepts, also for a long one that is taken', () => {
	expect(spareHandle('', () => 0)).toBe('friend1000');
	expect(spareHandle('mia', () => 0.99999)).toBe('mia9999');
	for (const from of ['', 'mia', 'a'.repeat(32)]) expect(spareHandle(from)).toMatch(HANDLE_RULE);
});

test('what somebody types is read the way the server stores it', () => {
	expect(cleanHandle(' @Mia_B ')).toBe('mia_b');
	expect(HANDLE_RULE.test(cleanHandle('mia berg'))).toBe(false);
});
