import { afterAll, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';

const memory = () => {
	const values = new Map<string, string>();
	return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => void values.set(key, value), removeItem: (key: string) => void values.delete(key) };
};
Object.assign(globalThis, { localStorage: memory(), sessionStorage: memory(), window: { addEventListener: () => {}, location: { hostname: 'a.test', protocol: 'https:', origin: 'https://a.test' }, matchMedia: () => ({ matches: false, addEventListener() {} }) } });
const saved = { document: globalThis.document, getComputedStyle: globalThis.getComputedStyle };
const root = { style: { setProperty() {}, removeProperty() {} }, dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, removeAttribute() {} };
globalThis.document = { documentElement: root, getElementById: () => ({ textContent: '', remove() {} }) } as unknown as Document;
globalThis.getComputedStyle = (() => ({ getPropertyValue: () => '' })) as unknown as typeof getComputedStyle;
mock.module('$app/environment', () => ({ browser: true, dev: false, building: false }));
let server = 'https://a.test';
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => server, goesToNobody: () => false, normalizeServerUrl: (url: string) => url, resolveServerUrl: () => ({ url: server }) }));
/** What each server keeps, and whether it can be reached. */
const kept: Record<string, Record<string, unknown>> = {};
let reachable = true;
/** A bad line: each request for the look waits here until the test lets it through. */
let onTheWay: (() => Promise<void>) | null = null;
const themeApi = await import('./themeApi');
mock.module('./themeApi', () => ({
	...themeApi,
	fetchThemePreferences: async () => { await onTheWay?.(); if (!reachable) throw new Error('offline'); return kept[server]; },
	saveThemePreferences: async (record: Record<string, unknown>) => { if (!reachable) throw new Error('offline'); kept[server] = { ...kept[server], ...record }; }
}));
afterAll(() => { Object.assign(globalThis, saved); });

const { setAuthToken } = await import('$lib/authSession');
const { initializeTheme } = await import('./initTheme');
const { saveThemeRecord } = await import('./themeRecord');
const { themeStore } = await import('./themeStore');
const ownFonts = { uniform_font_enabled: 1, uniform_font_family: 'serif', uniform_font_size: '14px', uniform_font_weight: '400', uniform_font_style: 'italic' };
const plain = { uniform_font_enabled: 0, uniform_font_family: null, uniform_font_size: null, uniform_font_weight: null, uniform_font_style: null };
async function open(url: string) {
	server = url;
	setAuthToken(`x.${btoa(JSON.stringify({ sub: '7' }))}.x`);
	await initializeTheme(true);
}

test('a change goes on top of the look this account has on this server', async () => {
	kept['https://a.test'] = { theme_id: 'forest', custom_theme: null, theme_ambient: null, ...plain };
	kept['https://b.test'] = { theme_id: 'blue', custom_theme: { colors: 'mine' }, theme_ambient: null, ...ownFonts };
	await open('https://a.test');
	reachable = false;
	await open('https://b.test');
	themeStore.setThemeId('light');
	// Nothing is saved anywhere before the account's own record is here.
	await expect(saveThemeRecord()).rejects.toThrow();
	reachable = true;
	await saveThemeRecord();
	expect(kept['https://b.test']).toMatchObject({ theme_id: 'light', custom_theme: { colors: 'mine' }, ...ownFonts });
	expect(kept['https://a.test'].theme_id).toBe('forest');
	// Without a line, each server still shows its own.
	reachable = false;
	await open('https://a.test');
	expect(get(themeStore).themeId).toBe('forest');
	await open('https://b.test');
	expect(get(themeStore)).toMatchObject({ themeId: 'light', uniformFontFamily: 'serif' });
});

test('a look chosen while the account\'s own is still on its way is the one that stays', async () => {
	reachable = true;
	kept['https://a.test'] = { theme_id: 'forest', custom_theme: null, theme_ambient: null, ...ownFonts };
	const waiting: (() => void)[] = [];
	onTheWay = () => new Promise((resolve) => { waiting.push(resolve); });
	const started = open('https://a.test');
	await Promise.resolve();
	themeStore.setThemeId('light');
	const saving = saveThemeRecord();
	await Promise.resolve();
	expect(waiting).toHaveLength(2);
	waiting[0]();
	await started;
	expect(get(themeStore)).toMatchObject({ themeId: 'light', uniformFontFamily: 'serif' });
	waiting[1]();
	await saving;
	onTheWay = null;
	expect(kept['https://a.test']).toMatchObject({ theme_id: 'light', ...ownFonts });
});

test('a look chosen without a line is still there after a reload', async () => {
	reachable = false;
	await open('https://a.test');
	themeStore.setThemeId('blue');
	await expect(saveThemeRecord()).rejects.toThrow();
	await open('https://a.test');
	expect(get(themeStore).themeId).toBe('blue');
	reachable = true;
});
