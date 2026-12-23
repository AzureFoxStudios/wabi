import { expect, mock, test } from 'bun:test';

class Storage {
	private items = new Map<string, string>();
	getItem = (key: string) => this.items.get(key) ?? null;
	setItem = (key: string, value: string) => { this.items.set(key, value); };
	removeItem = (key: string) => { this.items.delete(key); };
}
const location = { origin: 'tauri://localhost', hostname: 'localhost', protocol: 'tauri:', port: '', pathname: '/', href: 'tauri://localhost/' };
const win = { location, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true, open: () => { throw new Error('the desktop app opens no pop-up'); } };
Object.assign(globalThis, { window: win, location, localStorage: new Storage(), sessionStorage: new Storage(), document: { visibilityState: 'visible', addEventListener() {}, documentElement: { dataset: {} } } });

type Heard = { event: string; target: unknown; handler: (event: { payload: unknown }) => void };
const heard: Heard[] = [];
const asked: unknown[] = [];
let answer: () => Promise<string> = async () => 'detached-1';
const listen = async (event: string, handler: Heard['handler'], options?: { target: unknown }) => { heard.push({ event, handler, target: options?.target }); return () => {}; };
mock.module('$app/environment', () => ({ browser: true, building: false, dev: false }));
mock.module('$lib/tauri-platform', () => ({ isDesktopTauri: () => true, isTauriRuntime: () => true }));
mock.module('@tauri-apps/api/core', () => ({ invoke: (command: string, args: unknown) => { asked.push([command, args]); return answer(); } }));
mock.module('@tauri-apps/api/event', () => ({ listen, once: listen, emit: async () => {}, emitTo: async () => {} }));
const { openWindow, startPanelWindows, isWindowed } = await import('./panelWindows');
const { setConfiguredServerUrl } = await import('$lib/serverUrl');

const SERVER = 'https://a.example';
const request = { panel: 'users', server: SERVER, title: 'People · Wabi', wide: false };

test('the app is asked for the window, and a window that ends without a goodbye is off the list', async () => {
	setConfiguredServerUrl(SERVER, true);
	const stop = startPanelWindows(() => {});
	await Bun.sleep(5);
	expect(await openWindow(request)).toBe(true);
	expect(asked).toEqual([['open_panel_window', request]]);

	const main = heard.find((one) => one.event === 'wabi-window')!;
	expect(main.target).toEqual({ kind: 'WebviewWindow', label: 'main' });
	main.handler({ payload: { type: 'hello', id: 'detached-1', panelId: 'users', server: SERVER } });
	expect(isWindowed('users')).toBe(true);
	const ended = heard.find((one) => one.event === 'tauri://destroyed')!;
	expect(ended.target).toEqual({ kind: 'WebviewWindow', label: 'detached-1' });
	ended.handler({ payload: null });
	expect(isWindowed('users')).toBe(false);
	stop();
});

test('a refusal of the app is a window that did not open', async () => {
	const told = console.error;
	console.error = () => {};
	answer = async () => { throw 'This is not a panel'; };
	expect(await openWindow(request)).toBe(false);
	console.error = told;
});
