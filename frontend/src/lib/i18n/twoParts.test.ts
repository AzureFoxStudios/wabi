// A language comes in two parts. Whoever opens a screen of the second one must not see names of texts: not while
// it is on its way, not in the middle of a switch, and not when it gets lost.
import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';

const gate = () => { let open!: (value: unknown) => void; const here = new Promise((resolve) => { open = resolve; }); return { here, open }; };
mock.module('$app/environment', () => ({ browser: false, dev: false, building: false, version: 'test' }));
mock.module('$lib/withRetries', () => ({ withRetries: async (load: () => Promise<unknown>) => { try { return await load(); } catch { return load(); } }, pauseOrOnline: async () => {} }));
mock.module('./later/en', () => ({ default: { second: { title: 'Second part' } } }));
/** What becomes of the second part of a language on its way. Without an entry it is there at once. */
const way: Record<string, () => Promise<unknown>> = {};
const page = globalThis as { window?: unknown; document?: unknown };
let i18n: typeof import('./index');
beforeAll(async () => {
	page.document = { documentElement: { setAttribute: () => {} } };
	page.window = Object.assign(new EventTarget(), { __wabiFetchLaterText: (code: string) => way[code]?.() ?? Promise.resolve() });
	i18n = await import('./index');
	i18n.initI18n();
});
afterAll(() => { delete page.window; delete page.document; });
const settled = async (promise: Promise<unknown>) => { let done = false; void promise.then(() => { done = true; }, () => { done = true; }); await new Promise((next) => setTimeout(next, 20)); return done; };
const pack = (code: string, first: () => Promise<unknown> = async () => {}) => i18n.registerLanguagePack({
	code, label: code, script: 'latin', complete: true,
	load: async () => { await first(); return { first: { title: code } }; },
	loadLater: async () => ({ second: { title: `${code} second` } })
});
const title = () => get(i18n._)('second.title');

test('words that get lost: said once, English stands in as soon as it is there, and the next screen asks again', async () => {
	// Signed in with a language of one's own: its first words came with the sign-in page.
	let gone = 0; // so often the file itself fails, after it was fetched ahead
	i18n.registerLanguagePack({ code: 'vv', label: 'vv', script: 'latin', complete: true, loadDoor: async () => ({ door: { title: 'vv' } }), load: async () => ({ first: { title: 'vv' } }), loadLater: async () => { if (gone-- > 0) throw new Error('gone'); return { second: { title: 'vv second' } }; } });
	await i18n.setAppLocale('vv');
	await i18n.loadAppMessages();
	const lost = new Set(['vv', 'en']), lose = (code: string) => () => (lost.has(code) ? Promise.reject(new Error('lost')) : Promise.resolve());
	way.vv = lose('vv'); way.en = lose('en');
	let told = 0, line = false, pauses = 0;
	const hear = () => { told++; }, stop = i18n.screenOnItsWay.subscribe((shown) => { line ||= shown; });
	window.addEventListener('vite:preloadError', hear);
	const screen = i18n.withLaterWords(Promise.resolve('screen'), async () => {
		if (++pauses === 2) lost.delete('en');
		await new Promise((next) => setTimeout(next, 250));
	});
	expect(await screen).toBe('screen');
	expect([told, pauses, get(i18n._)('first.title'), title()]).toEqual([1, 2, 'vv', 'Second part']);
	expect([line, get(i18n.screenOnItsWay)]).toEqual([true, false]);
	lost.clear();
	gone = 2;
	await i18n.withLaterWords(Promise.resolve());
	expect([told, title()]).toEqual([1, 'Second part']);
	await i18n.withLaterWords(Promise.resolve());
	expect([told, title()]).toEqual([1, 'vv second']);
	window.removeEventListener('vite:preloadError', hear);
	stop();
});

test('a screen that gets lost itself says so at once', async () => {
	await expect(i18n.withLaterWords(Promise.reject(new Error('the screen')))).rejects.toThrow('the screen');
	expect(get(i18n.screenOnItsWay)).toBe(false);
});

test('a screen waits for the words of the language that is on the screen, not only for those of the next one', async () => {
	const old = gate(), next = gate();
	way.aa = () => old.here;
	pack('aa');
	await i18n.setAppLocale('aa');
	pack('xx', () => next.here);
	const switching = i18n.setAppLocale('xx');
	const screen = i18n.withLaterWords(Promise.resolve('screen'));
	expect(await settled(screen)).toBe(false);
	expect(get(i18n.currentLocale)).toBe('aa');
	old.open(null);
	expect(await screen).toBe('screen');
	expect(title()).toBe('aa second');
	next.open(null);
	await switching;
	expect(get(i18n.currentLocale)).toBe('xx');
	expect(title()).toBe('xx second');
});

test('a language that cannot be fetched leaves the one on the screen, whichever that is', async () => {
	i18n.registerLanguagePack({ code: 'yy', label: 'Lost', script: 'latin', load: async () => { throw new Error('lost'); } });
	await i18n.setAppLocale('yy');
	expect(get(i18n.currentLocale)).toBe('xx');
	await i18n.withLaterWords(Promise.resolve());
	expect(title()).toBe('xx second');
});

test('of two quick switches the last one counts', async () => {
	const slow = gate();
	pack('zz', () => slow.here);
	const first = i18n.setAppLocale('zz'), second = i18n.setAppLocale('en');
	await second;
	slow.open(null);
	await first;
	expect(get(i18n.currentLocale)).toBe('en');
});

test('a page of its own is told about a lost part only when the other one is through', async () => {
	const slow = gate();
	pack('bb');
	await i18n.setAppLocale('bb');
	way.bb = () => slow.here;
	Object.assign(window, { __wabiFetchText: () => Promise.reject(new Error('lost')) });
	const words = i18n.loadAllMessages();
	expect(await settled(words)).toBe(false);
	slow.open(null);
	await expect(words).rejects.toThrow('lost');
});
