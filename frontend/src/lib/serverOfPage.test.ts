import { beforeEach, expect, mock, test } from 'bun:test';

mock.module('$app/environment', () => ({ browser: true, dev: false, building: false }));
let address = new URL('https://wabi.test/c/art');
const kept = new Map<string, string>(), inTab = new Map<string, string>();
const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value), removeItem: (key: string) => void kept.delete(key) };
const page: Record<string, unknown> = { get location() { return address; } };
Object.assign(globalThis, { localStorage: storage, sessionStorage: { getItem: (key: string) => inTab.get(key) ?? null, setItem: (key: string, value: string) => void inTab.set(key, value), removeItem: (key: string) => void inTab.delete(key) }, window: page });
// The address is worked out while this loads, so it must not need anything that comes later in the file.
const { moveToServerAddress, resolveServerUrl, serverIsThisWindowsOnly, serverOfPage, setConfiguredServerUrl, useServerForDestination, useServerInThisTab } = await import('./serverUrl');
const choose = (url: string) => { kept.set('wabi.serverUrl', url); kept.set('wabi.serverUrlRemember', 'true'); kept.set('wabi.serverUrlCachedAt', String(Date.now())); };
beforeEach(() => { kept.clear(); inTab.clear(); delete page.__TAURI_INTERNALS__; address = new URL('https://wabi.test/c/art'); });

test('a page belongs to the server it was opened at, whichever one is in use', () => {
	expect([resolveServerUrl().url, serverOfPage()]).toEqual(['https://wabi.test', 'https://wabi.test']);
	choose('https://other.test');
	expect([resolveServerUrl().url, serverOfPage()]).toEqual(['https://other.test', 'https://wabi.test']);
	address = new URL('http://192.168.1.5:3000/');
	expect(serverOfPage()).toBe('http://192.168.1.5:3000');
});

test('the desktop app and the dev server are pages of no server', () => {
	address = new URL('http://localhost:5173/');
	expect(serverOfPage()).toBeNull();
	for (const its of ['https://tauri.localhost/', 'tauri://localhost/']) {
		address = new URL(its);
		page.__TAURI_INTERNALS__ = {};
		expect(serverOfPage()).toBeNull();
	}
});

test('a link brings one tab to its server, and the choice for all tabs stays until somebody makes a new one', () => {
	choose('https://other.test');
	useServerInThisTab('https://wabi.test');
	expect([resolveServerUrl().url, kept.get('wabi.serverUrl'), serverIsThisWindowsOnly()]).toEqual(['https://wabi.test', 'https://other.test', true]);
	// Its server answers at another address: still only here.
	moveToServerAddress('https://two.wabi.test');
	expect([resolveServerUrl().url, kept.get('wabi.serverUrl')]).toEqual(['https://two.wabi.test', 'https://other.test']);
	setConfiguredServerUrl('https://third.test', true);
	expect([resolveServerUrl().url, kept.get('wabi.serverUrl'), serverIsThisWindowsOnly()]).toEqual(['https://third.test', 'https://third.test', false]);
	moveToServerAddress('https://two.third.test');
	expect(kept.get('wabi.serverUrl')).toBe('https://two.third.test');
});

test('choosing a place on this page chooses this page server for this tab, not another remembered one', () => {
	choose('https://other.test');
	useServerForDestination('/test');
	expect([resolveServerUrl().url, kept.get('wabi.serverUrl'), serverIsThisWindowsOnly()]).toEqual(['https://wabi.test', 'https://other.test', true]);
	inTab.clear();
	choose('https://other.test');
	useServerForDestination('https://friends.test/');
	expect([resolveServerUrl().url, kept.get('wabi.serverUrl')]).toEqual(['https://other.test', 'https://other.test']);
});
