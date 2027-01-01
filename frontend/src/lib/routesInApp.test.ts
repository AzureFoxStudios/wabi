import { expect, test } from 'bun:test';
import { readdir } from 'node:fs/promises';

// A page beside these would open without the app's layout: no styles, no words, no notices, and nothing fails.
test('every page is in (app), but for the invitation, which has a light layout of its own', async () => {
	const here = await readdir(new URL('../routes/', import.meta.url));
	expect(here.sort()).toEqual(['(app)', '+error.svelte', '+layout.ts', 'join']);
	expect((await readdir(new URL('../routes/join/', import.meta.url))).sort()).toEqual(['+layout.svelte', '+page.svelte']);
});
