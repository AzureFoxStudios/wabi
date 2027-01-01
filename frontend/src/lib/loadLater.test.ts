import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { addressIn, askUntilThere, once, scriptLater } from './loadLater';

test('what did not arrive is asked for again, with longer pauses, and no more once nobody wants it', async () => {
	const pauses: number[] = [];
	const pause = async (ms: number) => { pauses.push(ms); };
	let asked = 0;
	expect(await askUntilThere(async () => { if (++asked < 7) throw new Error('lost'); return 'here'; }, () => true, pause)).toBe('here');
	expect(pauses).toEqual([2_000, 5_000, 15_000, 60_000, 60_000, 60_000]);
	asked = 0;
	expect(await askUntilThere(async () => { asked++; throw new Error('lost'); }, () => asked < 2, pause)).toBeNull();
	expect(asked).toBe(2);
});

test('what is there or on its way is not fetched twice, and what failed is', async () => {
	let asked = 0;
	const ask = once(async () => { if (++asked === 1) throw new Error('lost'); return asked; });
	await expect(ask()).rejects.toThrow('lost');
	expect(asked).toBe(1);
	expect(await Promise.all([ask(), ask()])).toEqual([2, 2]);
	expect(await ask()).toBe(2);
});

test('the address of the script stands in the line that loads it', () => {
	const here = 'http://192.168.1.23:3001/_app/immutable/chunks/app.js';
	expect(addressIn('()=>e(()=>import(`./C4f_-x.js`),__vite__mapDeps([0,1]),import.meta.url)', here)).toBe('http://192.168.1.23:3001/_app/immutable/chunks/C4f_-x.js');
	expect(addressIn('() => import("/node_modules/.vite/deps/katex.js?v=1")', here)).toBe('http://192.168.1.23:3001/node_modules/.vite/deps/katex.js?v=1');
	expect(addressIn('() => load()', here)).toBeNull();
});

test('a script that got lost is asked for under another address, and fetched once', async () => {
	const folder = mkdtempSync(join(tmpdir(), 'wabi-part-'));
	try {
		writeFileSync(join(folder, 'part.mjs'), "export const part = 'here';");
		let asked = 0;
		// As in Chrome: the first address never comes again.
		const ask = Object.assign(async () => { asked++; throw new Error('lost'); }, { toString: () => '() => import("./part.mjs")' });
		const get = scriptLater(ask, pathToFileURL(join(folder, 'app.js')).href, (file) => file.part);
		await expect(get()).rejects.toThrow('lost');
		expect(await Promise.all([get(), get()])).toEqual(['here', 'here']);
		expect(asked).toBe(1);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
});
