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
const sent: Array<{ target: unknown; payload: any }> = [];
/** What listens to the window being closed. As long as something does, it stays open. */
const closing = new Set<(event: { preventDefault(): void }) => Promise<void>>();
let answer: () => Promise<unknown> = async () => 'detached-1';
const listen = async (event: string, handler: Heard['handler'], options?: { target: unknown }) => { heard.push({ event, handler, target: options?.target }); return () => {}; };
mock.module('$app/environment', () => ({ browser: true, building: false, dev: false }));
mock.module('$lib/tauri-platform', () => ({ isDesktopTauri: () => true, isTauriRuntime: () => true }));
mock.module('@tauri-apps/api/core', () => ({ invoke: (command: string, args: unknown) => { asked.push([command, args]); return answer(); } }));
mock.module('@tauri-apps/api/event', () => ({ listen, once: listen, emit: async () => {}, emitTo: async (target: unknown, _event: string, payload: unknown) => { sent.push({ target, payload }); } }));
mock.module('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({
	setFocus: async () => { asked.push('main forward'); },
	close: async () => { if (closing.size) for (const run of [...closing]) await run({ preventDefault: () => { asked.push('kept open'); } }); else asked.push('closed'); },
	onCloseRequested: async (run: (event: { preventDefault(): void }) => Promise<void>) => { closing.add(run); return async () => { closing.delete(run); }; }
}), Window: { getByLabel: async (label: string) => ({ unminimize: async () => {}, setFocus: async () => { asked.push(`${label} forward`); } }) } }));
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

test('the main window opens the save window for a panel window it knows, and for no other', async () => {
	const input = { protocol: 1, suggestedName: 'note.md', bytesBase64: 'aGk=', byteLength: 2 };
	const stop = startPanelWindows(() => {});
	await Bun.sleep(5);
	const main = heard.findLast((one) => one.event === 'wabi-window')!;
	const save = async (id: string, request: number) => {
		sent.length = asked.length = 0;
		main.handler({ payload: { type: 'save', id, request, input } });
		await Bun.sleep(5);
		return sent.map((one) => one.payload);
	};
	answer = async () => ({ status: 'cancelled' });
	expect(await save('detached-3', 1)).toEqual([{ type: 'saved', request: 1, result: null }]);
	expect(asked).toEqual([]);

	main.handler({ payload: { type: 'hello', id: 'detached-3', panelId: 'notes', server: SERVER } });
	expect(await save('detached-3', 2)).toEqual([{ type: 'saving', request: 2 }, { type: 'saved', request: 2, result: { status: 'cancelled' } }]);
	expect(asked).toEqual(['main forward', ['workspace_export_file', { input }], 'detached-3 forward']);
	expect(sent.every((one) => (one.target as { label: string }).label === 'detached-3')).toBe(true);

	answer = async () => { throw 'Cannot use /home/someone'; };
	expect((await save('detached-3', 3)).at(-1)).toEqual({ type: 'saved', request: 3, result: null });
	stop();
});

test('closing a window asks while something in it is not sent, and closes it after that', async () => {
	const { askBeforeClosing, closeSelf } = await import('./windowLink');
	asked.length = 0;
	let unsent = true, yes = false;
	askBeforeClosing(() => unsent, async () => { asked.push('asked'); return yes; });
	await Bun.sleep(5);
	await closeSelf();
	expect(asked).toEqual(['kept open', 'asked']);
	asked.length = 0;
	yes = true;
	await closeSelf();
	expect(asked).toEqual(['kept open', 'asked', 'closed']);

	asked.length = 0;
	unsent = false;
	const stop = askBeforeClosing(() => unsent, async () => { asked.push('asked'); return yes; });
	await Bun.sleep(5);
	await closeSelf();
	expect(asked).toEqual(['kept open', 'closed']);
	await stop();
});
