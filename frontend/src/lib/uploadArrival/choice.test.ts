import { afterEach, describe, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { readFileSync } from 'node:fs';
import { ARRIVAL_KEY, chooseArrival, storedArrival, uploadArrival } from './choice';
import { ARRIVAL_KINDS, DEFAULT_ARRIVAL } from './kinds';

const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
const useStorage = (value: unknown) => Object.defineProperty(globalThis, 'localStorage', { value, configurable: true, writable: true });
afterEach(() => { if (before) Object.defineProperty(globalThis, 'localStorage', before); else delete (globalThis as { localStorage?: unknown }).localStorage; });

function memory(entries: Record<string, string> = {}) {
	const kept = new Map(Object.entries(entries));
	return { kept, getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) };
}

describe('the choice of an upload animation', () => {
	test('is the color flood until somebody chooses', () => {
		useStorage(memory());
		expect(storedArrival()).toBe('flood');
		expect(DEFAULT_ARRIVAL).toBe('flood');
	});
	test('is kept on this device under one key, and read back', () => {
		const storage = memory();
		useStorage(storage);
		for (const kind of ARRIVAL_KINDS) {
			chooseArrival(kind);
			expect([...storage.kept]).toEqual([[ARRIVAL_KEY, kind]]);
			expect(storedArrival()).toBe(kind);
			expect(get(uploadArrival)).toBe(kind);
		}
	});
	test('a kind this version does not have falls back to the default', () => {
		useStorage(memory({ [ARRIVAL_KEY]: 'print' }));
		expect(storedArrival()).toBe(DEFAULT_ARRIVAL);
	});
	test('closed or full storage breaks nothing', () => {
		useStorage({ getItem() { throw new Error('closed'); }, setItem() { throw new Error('full'); } });
		expect(storedArrival()).toBe(DEFAULT_ARRIVAL);
		expect(() => chooseArrival('ink')).not.toThrow();
		expect(get(uploadArrival)).toBe('ink');
	});
	test('it goes to no account and no server', () => {
		const source = readFileSync(new URL('./choice.ts', import.meta.url), 'utf8');
		expect([...source.matchAll(/from '([^']+)'/g)].map((match) => match[1])).toEqual(['svelte/store', './kinds']);
	});
});

test('every choice has its words in every language', () => {
	for (const language of ['en', 'es', 'th']) {
		const words = JSON.parse(readFileSync(new URL(`../i18n/locales/${language}.json`, import.meta.url), 'utf8')).upload_arrival;
		for (const key of ['title', 'hint', 'preview', 'size', 'large', 'small', 'pause', 'play', 'still', ...ARRIVAL_KINDS.flatMap((kind) => [kind, `${kind}_hint`])]) {
			expect([language, key, typeof words[key] === 'string' && words[key].trim().length > 0]).toEqual([language, key, true]);
		}
	}
});
