import { describe, expect, test } from 'bun:test';
import { lastLook, sourceLink } from './projectWorkflow';

const MINUTE = 60_000;
function memory(start: Record<string, string> = {}) {
	const kept = new Map(Object.entries(start));
	return { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value), kept };
}

describe('where a person left off', () => {
	test('a first visit has no earlier look, the next one starts where that ended', () => {
		const storage = memory();
		expect(lastLook('s', 1, 'p', 1000 * MINUTE, storage)).toBeNull();
		expect(lastLook('s', 1, 'p', 1600 * MINUTE, storage)).toBe(1000 * MINUTE);
	});
	test('opening it again a little later keeps what was new', () => {
		const storage = memory();
		lastLook('s', 1, 'p', 1000 * MINUTE, storage);
		lastLook('s', 1, 'p', 1600 * MINUTE, storage);
		expect(lastLook('s', 1, 'p', 1610 * MINUTE, storage)).toBe(1000 * MINUTE);
		expect(lastLook('s', 1, 'p', 1700 * MINUTE, storage)).toBe(1610 * MINUTE);
	});
	test('accounts, servers and projects are apart', () => {
		const storage = memory();
		lastLook('s', 1, 'p', 1000 * MINUTE, storage);
		expect([lastLook('s', 2, 'p', 1600 * MINUTE, storage), lastLook('t', 1, 'p', 1600 * MINUTE, storage), lastLook('s', 1, 'q', 1600 * MINUTE, storage)]).toEqual([null, null, null]);
	});
	test('damaged or refused storage is a first visit, not an error', () => {
		const key = 'wabi.projectLook.v1.["s",1,"p"]';
		for (const bad of ['{', '{"from":"x"}', '{"from":9,"seen":1}', `{"from":1,"seen":${9e15}}`]) expect(lastLook('s', 1, 'p', 1000 * MINUTE, memory({ [key]: bad }))).toBeNull();
		expect(lastLook('s', 1, 'p', 1, { getItem: () => { throw new Error('blocked'); }, setItem: () => {} })).toBeNull();
	});
});

test('only a web address becomes a link', () => {
	expect(sourceLink(' https://wabi.example/x?y=1 ')).toBe('https://wabi.example/x?y=1');
	for (const words of ['javascript:alert(1)', 'data:text/html,x', 'Tuesday call', 'https://a b', '', 'see https://x.example']) expect(sourceLink(words)).toBeNull();
});
