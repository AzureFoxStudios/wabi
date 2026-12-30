import { afterEach, expect, mock, test } from 'bun:test';
import { readable, writable } from 'svelte/store';

class Storage {
	private items = new Map<string, string>();
	getItem = (key: string) => this.items.get(key) ?? null;
	setItem = (key: string, value: string) => { this.items.set(key, value); };
	removeItem = (key: string) => { this.items.delete(key); };
}
let phone = false;
const location = { origin: 'https://app.example', hostname: 'app.example', protocol: 'https:', port: '', pathname: '/', href: 'https://app.example/' };
const win: Record<string, unknown> = { location, addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: phone, addEventListener() {}, removeEventListener() {} }), innerWidth: 1440, innerHeight: 900 };
Object.assign(globalThis, { window: win, location, localStorage: new Storage(), sessionStorage: new Storage(), document: { visibilityState: 'visible', addEventListener() {}, documentElement: { dataset: {}, classList: { toggle() {}, add() {}, remove() {} }, style: { setProperty() {} } }, querySelector: () => null } });
let desktop = false, phoneApp = false;
mock.module('$app/environment', () => ({ browser: true, building: false, dev: false }));
mock.module('$lib/tauri-platform', () => ({ isDesktopTauri: () => desktop, isMobileTauri: () => phoneApp, isTauriRuntime: () => desktop || phoneApp }));
const windows = writable(true);
mock.module('$lib/motion/animationQuality', () => ({ windowsEnabled: windows }));
mock.module('$lib/i18n', () => ({ _: readable((key: string) => key) }));
const { canOpenDetachedPanel, canOpenInWindow, readDetachedPanel } = await import('./detachedPanels');
const { setConfiguredServerUrl } = await import('./serverUrl');
const { channelPanelManifest } = await import('./channelDockPanelIds');

// Regression: /detached?panel=channel:x&name=anything showed "anything" as the channel's name.
test('the address says which channel, never what it is called', () => {
	const read = readDetachedPanel(new URL('https://app.example/detached?panel=channel:pay-here&server=https://a.example&name=announcements'));
	expect(read?.panel.id).toBe('channel:pay-here');
	expect(read?.panel.component).toBe('channel-chat');
	expect(read?.panel.label).toBe('chat_header.channel_word');
	expect(readDetachedPanel(new URL('https://app.example/detached?panel=users'))?.panel.label).toBe('People');
	expect(readDetachedPanel(new URL('https://app.example/detached?panel=calls'))).toBeNull();
});

// The desktop app writes the address itself (src-tauri/src/pop_out.rs), and its test reads the same list.
test('an address the desktop app writes is read back as it was meant', async () => {
	const rows = await Bun.file(new URL('../../../src-tauri/src/pop_out_addresses.json', import.meta.url).pathname).json() as { panel: string; server: string; address: string }[];
	const opened = rows.map(({ panel, server, address }) => {
		const url = new URL(address, 'http://tauri.localhost/personal?panel=map#x');
		expect([url.pathname, url.hash, [...url.searchParams]]).toEqual(['/detached', '', [['panel', panel], ['server', server]]]);
		const read = readDetachedPanel(url);
		if (read) expect([read.panel.id as string, read.server]).toEqual([panel, server]);
		return read?.panel.id ?? null;
	});
	expect(opened).toEqual(['channel:general-1', 'users', 'users', null, null, null, null]);
});

// Regression: such a window stopped at once and said that the main window had moved to another server.
test('the desktop app offers no window while only this one knows the server; a pop-up takes the address along', () => {
	const chat = channelPanelManifest({ id: 'c1', name: 'general' })!;
	for (const [where, remembered, unremembered] of [[true, true, false], [false, true, true]] as const) {
		desktop = where;
		setConfiguredServerUrl('https://a.example', true);
		expect(canOpenInWindow(chat)).toBe(remembered);
		setConfiguredServerUrl('https://a.example', false);
		expect(canOpenInWindow(chat)).toBe(unremembered);
	}
});

// Settings › Layout & panels.
test('"Keep panels inline" does what it says: no panel or room is offered a window of its own', () => {
	const chat = channelPanelManifest({ id: 'c1', name: 'general' })!;
	setConfiguredServerUrl('https://a.example', true);
	for (const where of [true, false]) {
		desktop = where;
		windows.set(true);
		expect([canOpenInWindow(chat), canOpenDetachedPanel()]).toEqual([true, true]);
		windows.set(false);
		expect([canOpenInWindow(chat), canOpenDetachedPanel()]).toEqual([false, false]);
	}
});
// Regression: the menu of a room on a phone offered a window of its own.
test('a phone has one window', () => {
	phone = true;
	expect(canOpenDetachedPanel()).toBe(false);
	phone = false;
	expect(canOpenDetachedPanel()).toBe(true);
});
// A tablet is as wide as a computer. A window would come in place of Wabi there, or not at all.
test('so has the phone app, on a tablet too', () => {
	phoneApp = true;
	expect([canOpenInWindow(channelPanelManifest({ id: 'c1', name: 'general' })!), canOpenDetachedPanel()]).toEqual([false, false]);
});
afterEach(() => { desktop = phoneApp = false; windows.set(true); });
