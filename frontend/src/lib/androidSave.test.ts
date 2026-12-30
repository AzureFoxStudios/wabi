/** In the Android app a download ends nowhere, so what somebody saves goes to the share sheet. */
import { beforeEach, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';

let asked: [string, any][] = [];
mock.module('$app/environment', () => ({ browser: true, building: false, dev: false }));
mock.module('$lib/tauri-platform', () => ({ getTauriPlatform: () => 'android', isDesktopTauri: () => false, isMobileTauri: () => true, isTauriRuntime: () => true, isMainWindow: () => true }));
mock.module('@tauri-apps/api/core', () => ({ invoke: async (command: string, args: unknown) => { asked.push([command, args]); return command === 'phone_share_begin' ? 'one' : null; } }));
(globalThis as any).FileReader ??= class {
	result = ''; onload = () => {};
	async readAsDataURL(piece: Blob) { this.result = `data:;base64,${Buffer.from(await piece.arrayBuffer()).toString('base64')}`; this.onload(); }
};
const { download, saveToComputer, workspaceExportState } = await import('./workspaces/fileExport');
const { installOutsideLinks } = await import('./outsideLinks');

beforeEach(() => { asked = []; });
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
