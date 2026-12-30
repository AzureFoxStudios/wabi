import { expect, mock, test } from 'bun:test';

// A panel in a desktop window of its own: it may not call the save command, so the main window does.
const location = { origin: 'tauri://localhost', hostname: 'localhost', protocol: 'tauri:', port: '', pathname: '/detached', href: 'tauri://localhost/detached' };
const items = new Map<string, string>();
const storage = { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => { items.set(key, value); }, removeItem: (key: string) => { items.delete(key); } };
const win = { location, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true };
Object.assign(globalThis, { window: win, location, localStorage: storage, sessionStorage: storage, document: { visibilityState: 'visible', addEventListener() {}, documentElement: { dataset: {} } } });

const asked: string[] = [];
const toMain: any[] = [];
let tell: (message: any) => void = () => {};
let onSave: (message: any) => void = () => {};
mock.module('$app/environment', () => ({ browser: true, building: false, dev: false }));
mock.module('$lib/tauri-platform', () => ({ isDesktopTauri: () => true, isTauriRuntime: () => true, getTauriPlatform: () => 'desktop' }));
mock.module('@tauri-apps/api/core', () => ({ invoke: async (command: string) => { asked.push(command); throw new Error('refused'); } }));
mock.module('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ label: 'detached-7' }) }));
mock.module('@tauri-apps/api/event', () => ({
	listen: async (event: string, handler: (event: { payload: any }) => void) => {
		if (event === 'wabi-window') tell = (payload) => handler({ payload });
		return () => {};
	},
	emit: async () => {},
	emitTo: async (_target: unknown, _event: string, payload: any) => {
		toMain.push(payload);
		if (payload.type === 'token') tell({ type: 'token', request: payload.request, token: null, ended: false, guest: false });
		if (payload.type === 'save') onSave(payload);
	}
}));
const { saveToComputer } = await import('./workspaces/fileExport');
const { startDetachedSession } = await import('./detachedSession');
const { setConfiguredServerUrl } = await import('./serverUrl');
setConfiguredServerUrl('https://a.example', true);
await startDetachedSession('https://a.example', 'notes');

const sha256 = async (text: string) => Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).toString('hex');

test('a save in a window of its own goes through the main window, with the name and the bytes', async () => {
	onSave = async ({ request, input }) => {
		tell({ type: 'saving', request });
		const text = Buffer.from(input.bytesBase64, 'base64').toString();
		tell({ type: 'saved', request, result: { status: 'saved', bytesWritten: input.byteLength, directorySynced: true, sha256: await sha256(text) } });
	};
	expect(await saveToComputer('note.md', new Blob(['สวัสดี']))).toBe('saved');
	const save = toMain.find((message) => message.type === 'save');
	expect([save.id, save.input.suggestedName]).toEqual(['detached-7', 'note.md']);
	expect(asked).toEqual([]);
});

test('a person who closes the save window is told nothing, a refusal is told', async () => {
	onSave = ({ request }) => tell({ type: 'saved', request, result: { status: 'cancelled' } });
	expect(await saveToComputer('note.md', new Blob(['x']))).toBe('cancelled');
	onSave = ({ request }) => tell({ type: 'saved', request, result: null });
	expect(await saveToComputer('note.md', new Blob(['x']))).toBe('uncertain');
});
