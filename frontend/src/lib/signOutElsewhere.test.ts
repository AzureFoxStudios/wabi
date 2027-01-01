import { expect, mock, test } from 'bun:test';
import { get, writable } from 'svelte/store';

mock.module('$app/environment', () => ({ browser: true, dev: false, building: false }));
// Both pull in the whole app; neither has a part in this.
mock.module('$lib/profileSave', () => ({ saveProfilePatch: async () => {} }));
mock.module('$lib/notes/scope', () => ({ notebookOwner: writable({ owner: null }), captureNotebookOwner: async () => null }));
const storage = () => {
	const values = new Map<string, string>();
	return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => void values.set(key, value), removeItem: (key: string) => void values.delete(key), key: (at: number) => [...values.keys()][at] ?? null, get length() { return values.size; } };
};
Object.assign(globalThis, {
	localStorage: storage(), sessionStorage: storage(), document: {},
	window: { addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true, location: new URL('https://a.test/') }
});
const { clearAuthSession } = await import('./authSession');
const { ownPageRequest } = await import('./profilePage/client');
const { targets } = await import('./workspaces/bridge');

test('a sign-out of another server leaves what is open here, one of this server closes it', () => {
	const open = () => [get(ownPageRequest), get(targets).documents];
	ownPageRequest.set({ edit: true });
	targets.set({ documents: { id: 'plan' } });
	clearAuthSession('https://b.test');
	expect(open()).toEqual([{ edit: true }, { id: 'plan' }]);
	clearAuthSession('https://a.test');
	expect(open()).toEqual([null, undefined]);
});
