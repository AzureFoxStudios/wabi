/** In the Android app a download ends nowhere, so what somebody saves goes to the share sheet. */
import { beforeEach, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';
import { addMessages, init } from 'svelte-i18n';
import en from './i18n/locales/en.json';

addMessages('en', en as never);
init({ fallbackLocale: 'en', initialLocale: 'en' });
let asked: [string, any][] = [], refuses = false;
mock.module('$lib/tauri-platform', () => ({ getTauriPlatform: () => 'android', isDesktopTauri: () => false, isMobileTauri: () => true, isTauriRuntime: () => true, isMainWindow: () => true }));
mock.module('./addonInventory', () => ({ hasAddonCapability: async () => false })); // looks for the add-ons in the way of the build
mock.module('@tauri-apps/api/core', () => ({ Channel: class {}, invoke: async (command: string, args: unknown) => { if (refuses) throw new Error('no app takes this'); asked.push([command, args]); return command === 'phone_share_begin' ? 'one' : null; } }));
(globalThis as any).FileReader ??= class {
	result = ''; onload = () => {};
	async readAsDataURL(piece: Blob) { this.result = `data:;base64,${Buffer.from(await piece.arrayBuffer()).toString('base64')}`; this.onload(); }
};
const { download, saveToComputer, workspaceExportState } = await import('./workspaces/fileExport');
const { installOutsideLinks } = await import('./outsideLinks');

beforeEach(() => { asked = []; refuses = false; });
const commands = () => asked.map(([command]) => command);
const shared = async () => {
	while (!commands().includes('phone_share_open')) await new Promise((resolve) => setTimeout(resolve, 5));
	return asked.at(-1)![1].files;
};

test('the file goes there under a safe name and a kind that other apps know, and nothing says that it was saved', async () => {
	expect(await saveToComputer('my/notes.txt', new Blob(['สวัสดี'], { type: 'text/plain;charset=utf-8' }))).toBe('cancelled');
	expect(commands()).toEqual(['phone_share_begin', 'phone_share_add', 'phone_share_open']);
	expect(Buffer.from(asked[1][1].data, 'base64').toString()).toBe('สวัสดี');
	expect(asked[2][1].files).toEqual([{ name: 'my_notes.txt', mime: 'text/plain' }]);
});

test('it waits until Wabi is in front again: Android opens nothing for an app behind another one, and does not say so', async () => {
	const before = globalThis.document;
	const page = { visibilityState: 'hidden', look: () => {}, addEventListener(_: string, look: () => void) { page.look = look; }, removeEventListener() {} };
	globalThis.document = page as never;
	try {
		const saving = saveToComputer('film.mp4', new Blob(['film']));
		while (!commands().includes('phone_share_add')) await Bun.sleep(1);
		page.look();
		await Bun.sleep(0);
		expect(commands()).not.toContain('phone_share_open');
		page.visibilityState = 'visible';
		page.look();
		await saving;
		expect(commands()).toContain('phone_share_open');
	} finally { globalThis.document = before; }
});

/** What `act` answers, and the links it pressed: a download in a browser. */
async function pressing<T>(act: () => Promise<T>): Promise<{ answer: T; pressed: string[] }> {
	const before = globalThis.document, pressed: string[] = [];
	globalThis.document = { createElement: () => ({ href: '', click() { pressed.push(this.href); }, remove() {} }), body: { appendChild() {} } } as never;
	try { return { answer: await act(), pressed }; } finally { globalThis.document = before; }
}

test('the picture of a payment goes there, and nothing says that it was saved', async () => {
	const { savePaymentQrImage } = await import('./payments/paymentSheetActions');
	const { answer, pressed } = await pressing(() => savePaymentQrImage('data:image/png;base64,AA=='));
	expect(pressed).toEqual(['data:image/png;base64,AA==']);
	expect(answer).toEqual({});
});

test('what the share sheet does not take is not called saved: a download opens the same sheet again', async () => {
	const { shareOut } = await import('./share/shareOut');
	refuses = true;
	expect(await pressing(() => shareOut({ files: [new File(['x'], 'a.jpg')] }))).toEqual({ answer: 'failed', pressed: [] });
});

test('a file that came and that the sheet does not take is not called gone', async () => {
	const [{ openUploadAndTell }, { toasts }] = await Promise.all([import('./openUpload'), import('./toast')]);
	const before = globalThis.fetch;
	globalThis.fetch = (async () => new Response('plan')) as never;
	refuses = true;
	try { await openUploadAndTell('https://other.example/uploads/plan.pdf?lk=1&le=5000&lu=2&lsi=a-b&li=3&ls=ab', { save: true }); } finally { globalThis.fetch = before; }
	expect(toasts.snapshot().current?.message).toBe('That could not be shared.');
	toasts.clear();
});

test('a picture of a payment that this page may not read opens in the browser', async () => {
	const { savePaymentQrImage } = await import('./payments/paymentSheetActions');
	const before = { fetch: globalThis.fetch, open: globalThis.window?.open }, opened: string[] = [];
	globalThis.fetch = (async () => { throw new TypeError('Failed to fetch'); }) as never;
	((globalThis as any).window ??= globalThis).open = (url: string) => { opened.push(url); return null; };
	try {
		const { pressed } = await pressing(() => savePaymentQrImage('https://pay.example/qr.png'));
		expect([opened, pressed]).toEqual([['https://pay.example/qr.png'], []]);
	} finally { globalThis.fetch = before.fetch; globalThis.window.open = before.open; }
});

test('an export of a document goes there too, and nobody is sent to the downloads of a browser', async () => {
	download('plan.json', '{"a":1}');
	expect(await shared()).toEqual([{ name: 'plan.json', mime: 'application/json' }]);
	expect(get(workspaceExportState)).toEqual({ phase: 'idle', message: '' });
});

test('a video of 40 MB as well: the limit belongs to the save window of the desktop app', async () => {
	const film = new Blob([new Uint8Array(40 * 1024 * 1024)], { type: 'video/mp4' }), browser: string[] = [];
	const view = {
		location: { origin: 'http://tauri.localhost' }, document: { baseURI: 'http://tauri.localhost/' }, open() {}, fetch, setTimeout,
		URL: { createObjectURL: () => 'blob:http://tauri.localhost/1', revokeObjectURL() {} }, addEventListener() {}, removeEventListener() {},
		HTMLAnchorElement: class { constructor(readonly attributes: Record<string, string>) {} click() { browser.push('download'); } getAttribute(name: string) { return this.attributes[name] ?? null; } }
	};
	const stop = installOutsideLinks(view as any);
	new view.HTMLAnchorElement({ download: 'film.mp4', href: (view.URL.createObjectURL as (blob: Blob) => string)(film) }).click();
	expect(await shared()).toEqual([{ name: 'film.mp4', mime: 'video/mp4' }]);
	expect(browser).toEqual([]);
	stop();
});
