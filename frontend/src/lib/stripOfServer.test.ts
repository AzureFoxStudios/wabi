import { expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';

const values = new Map<string, string>([['wabi:stub-strip', '["users","channel:1"]']]);
Object.assign(globalThis, {
	localStorage: { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => void values.set(key, value), removeItem: (key: string) => void values.delete(key) },
	window: { addEventListener: () => {} }
});
let server = '';
mock.module('./serverUrl', () => ({ getServerUrl: () => server, normalizeServerUrl: (url: string) => url, resolveServerUrl: () => ({ url: server }) }));
/** A window loads on a server. */
async function open(url: string) {
	server = url;
	return (await import(`./layoutStoreStates?on=${crypto.randomUUID()}`) as typeof import('./layoutStoreStates')).stubStrip;
}

test('a docked room stays on the strip of its own server', async () => {
	// The strip from before belongs to whoever comes first.
	const harbour = await open('https://harbour.test');
	expect(get(harbour)).toEqual(['users', 'channel:1']);
	const attic = await open('https://attic.test');
	expect(get(attic)).toEqual(['users']);
	attic.set(['users', 'notes', 'channel:1']);
	attic.set(['notes', 'users']);
	expect(get(await open('https://harbour.test'))).toEqual(['users', 'channel:1']);
	expect(get(await open('https://attic.test'))).toEqual(['notes', 'users']);
});
