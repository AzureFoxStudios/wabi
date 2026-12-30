/** In the Android app a download ends nowhere, so what somebody saves goes to the share sheet. */
import { expect, mock, test } from 'bun:test';

const asked: [string, any][] = [];
mock.module('$app/environment', () => ({ browser: true, building: false, dev: false }));
mock.module('$lib/tauri-platform', () => ({ getTauriPlatform: () => 'android', isDesktopTauri: () => false, isTauriRuntime: () => true, isMainWindow: () => true }));
mock.module('@tauri-apps/api/core', () => ({ invoke: async (command: string, args: unknown) => { asked.push([command, args]); return command === 'phone_share_begin' ? 'one' : null; } }));
(globalThis as any).FileReader ??= class {
	result = ''; onload = () => {};
	async readAsDataURL(piece: Blob) { this.result = `data:;base64,${Buffer.from(await piece.arrayBuffer()).toString('base64')}`; this.onload(); }
};
const { saveToComputer } = await import('./workspaces/fileExport');

test('the file goes there under a safe name and a kind that other apps know, and nothing says that it was saved', async () => {
	expect(await saveToComputer('my/notes.txt', new Blob(['สวัสดี'], { type: 'text/plain;charset=utf-8' }))).toBe('cancelled');
	expect(asked.map(([command]) => command)).toEqual(['phone_share_begin', 'phone_share_add', 'phone_share_open']);
	expect(Buffer.from(asked[1][1].data, 'base64').toString()).toBe('สวัสดี');
	expect(asked[2][1].files).toEqual([{ name: 'my_notes.txt', mime: 'text/plain' }]);
});
