import { expect, mock, test } from 'bun:test';

// Words are somebody else's job (i18n/words tests); here a piece only has to wait for them.
let words = 0;
mock.module('$lib/i18n', () => ({ withLaterWords: async <T>(screen: Promise<T>) => { words += 1; return screen; } }));
mock.module('./i18n', () => ({ withLaterWords: async <T>(screen: Promise<T>) => { words += 1; return screen; } }));
mock.module('./withRetries', () => ({
	withRetries: async <T>(load: () => Promise<T>) => { try { return await load(); } catch { return load(); } },
	withStyles: <T>(load: () => Promise<T>) => load(),
	pauseOrOnline: async () => {}
}));
const { laterPart } = await import('./laterPart');

test('a piece is fetched once, and whoever opens it again has it at once', async () => {
	let fetched = 0;
	const part = laterPart(async () => { fetched += 1; return { default: 'page' }; }, import.meta.url);
	expect(part.now).toBeUndefined();
	expect(await Promise.all([part.ask(), part.ask()])).toEqual(['page', 'page']);
	expect(part.now).toBe('page');
	expect(await part.ask()).toBe('page');
	expect([fetched, words]).toEqual([1, 1]);
});

test('a piece that got lost is asked for again, and after giving up the next opening starts anew', async () => {
	let lost = 1;
	const part = laterPart(async () => { if (lost-- > 0) throw new Error('lost'); return { default: 'page' }; }, import.meta.url);
	expect(await part.ask()).toBe('page');
	let down = true;
	const other = laterPart(async () => { if (down) throw new Error('lost'); return { default: 'page' }; }, import.meta.url);
	await expect(other.ask()).rejects.toThrow('lost');
	expect(other.now).toBeUndefined();
	down = false;
	expect(await other.ask()).toBe('page');
});
