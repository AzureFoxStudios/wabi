import { expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';

mock.module('$app/environment', () => ({ browser: true, dev: false, building: false }));
const values = new Map<string, string>();
let full = false;
const storage = {
	getItem: (key: string) => values.get(key) ?? null,
	setItem: (key: string, value: string) => { if (full) throw new Error('full'); values.set(key, value); },
	removeItem: (key: string) => void values.delete(key)
};
const heard: ((event: { key: string }) => void)[] = [];
Object.assign(globalThis, { localStorage: storage, window: { addEventListener: (_: string, listener: (event: { key: string }) => void) => void heard.push(listener) } });
const { listOfAllWindows } = await import('./listOfAllWindows');
const clean = (stored: unknown) => (Array.isArray(stored) ? stored.filter((one) => typeof one === 'string') : []) as string[];

test('two windows that both add something keep both', () => {
	const first = listOfAllWindows('both', clean, []), second = listOfAllWindows('both', clean, []);
	first.update((now) => [...now, 'harbour']);
	second.update((now) => [...now, 'attic']);
	expect(JSON.parse(values.get('both')!)).toEqual(['harbour', 'attic']);
	for (const hear of heard) hear({ key: 'both' });
	expect(get(first)).toEqual(['harbour', 'attic']);
	// What one window took out does not come back with the other's next change.
	first.update((now) => now.filter((one) => one !== 'harbour'));
	second.update((now) => [...now, 'cellar']);
	expect(JSON.parse(values.get('both')!)).toEqual(['attic', 'cellar']);
});

test('without room in the storage a window keeps what it knows', () => {
	const list = listOfAllWindows('full', clean, []);
	list.update(() => ['harbour']);
	full = true;
	list.update((now) => [...now, 'attic']);
	list.update((now) => [...now, 'cellar']);
	expect(get(list)).toEqual(['harbour', 'attic', 'cellar']);
	full = false;
	list.update((now) => [...now, 'roof']);
	expect(JSON.parse(values.get('full')!)).toEqual(['harbour', 'attic', 'cellar', 'roof']);
});

test('something broken in the storage counts as nothing', () => {
	values.set('broken', '{');
	const list = listOfAllWindows('broken', clean, ['start']);
	expect(get(list)).toEqual(['start']);
	list.update((now) => [...now, 'more']);
	expect(JSON.parse(values.get('broken')!)).toEqual(['start', 'more']);
});
