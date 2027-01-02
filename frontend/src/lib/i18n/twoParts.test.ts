// A language comes in two parts. Whoever opens a screen of the second one in the middle of a switch must
// not see names of texts: neither in the language that still stands there nor in the one that takes its place.
import { beforeAll, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';

const gate = () => { let open!: (value: unknown) => void, lose!: (error: Error) => void; const here = new Promise((resolve, reject) => { open = resolve; lose = reject; }); return { here, open, lose }; };
mock.module('$app/environment', () => ({ browser: false, dev: false, building: false, version: 'test' }));
const english = gate();
let lost = true;
mock.module('./later/en', () => ({ default: { second: { title: 'Second part' } } }));
let i18n: typeof import('./index');
beforeAll(async () => {
	(globalThis as { window?: unknown }).window = Object.assign(new EventTarget(), { __wabiFetchLaterText: (code: string) => (code === 'en' ? english.here : code === 'qq' && lost ? Promise.reject(new Error('lost')) : Promise.resolve()) });
	i18n = await import('./index');
	i18n.initI18n();
	await i18n.loadAppMessages();
});
const settled = async (promise: Promise<unknown>) => { let done = false; void promise.then(() => { done = true; }, () => { done = true; }); await new Promise((next) => setTimeout(next, 20)); return done; };

test('a screen waits for the words of the language that is on the screen, not only for those of the next one', async () => {
	const next = gate();
	i18n.registerLanguagePack({ code: 'xx', label: 'Made up', script: 'latin', complete: true, load: async () => { await next.here; return { first: { title: 'Xx' } }; }, loadLater: async () => ({ second: { title: 'Xx zwei' } }) });
	const switching = i18n.setAppLocale('xx');
	const screen = i18n.withLaterWords(Promise.resolve('screen'));
	expect(await settled(screen)).toBe(false);
	expect(get(i18n.currentLocale)).toBe('en');
	english.open(null);
	expect(await screen).toBe('screen');
	expect(get(i18n._)('second.title')).toBe('Second part');
	next.open(null);
	await switching;
	expect(get(i18n.currentLocale)).toBe('xx');
	expect(get(i18n._)('second.title')).toBe('Xx zwei');
});

test('a language that cannot be fetched leaves the one on the screen, whichever that is', async () => {
	i18n.registerLanguagePack({ code: 'yy', label: 'Lost', script: 'latin', load: async () => { throw new Error('lost'); } });
	await i18n.setAppLocale('yy');
	expect(get(i18n.currentLocale)).toBe('xx');
	await i18n.withLaterWords(Promise.resolve());
	expect(get(i18n._)('second.title')).toBe('Xx zwei');
});

test('of two quick switches the last one counts', async () => {
	const slow = gate();
	i18n.registerLanguagePack({ code: 'zz', label: 'Slow', script: 'latin', complete: true, load: async () => { await slow.here; return {}; } });
	const first = i18n.setAppLocale('zz'), second = i18n.setAppLocale('en');
	await second;
	slow.open(null);
	await first;
	expect(get(i18n.currentLocale)).toBe('en');
});

test('a screen whose words get lost says so once and opens by itself when they are there', async () => {
	i18n.registerLanguagePack({ code: 'qq', label: 'Patient', script: 'latin', complete: true, load: async () => ({ first: { title: 'Qq' } }), loadLater: async () => ({ second: { title: 'Qq zwei' } }) });
	await i18n.setAppLocale('qq');
	let told = 0; const pauses: number[] = [];
	window.addEventListener('vite:preloadError', () => told++);
	let line = false; const stop = i18n.screenOnItsWay.subscribe((shown) => { line ||= shown; });
	const screen = i18n.withLaterWords(Promise.resolve('screen'), async (ms) => { pauses.push(ms); lost = pauses.length < 2; });
	expect(await screen).toBe('screen');
	expect([told, pauses.length, get(i18n._)('second.title')]).toEqual([1, 2, 'Qq zwei']);
	expect([line, get(i18n.screenOnItsWay)]).toEqual([true, false]);
	stop();
}, 30_000);
