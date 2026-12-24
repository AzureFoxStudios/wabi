import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { storageListNote } from './storageListNote';
import en from './i18n/locales/en.json';
import es from './i18n/locales/es.json';
import th from './i18n/locales/th.json';

const note = (change: Partial<Parameters<typeof storageListNote>[0]>) =>
	storageListNote({ isOwner: false, hiddenPrivateFiles: 0, listed: 0, visible: 0, query: '', kind: 'all', ...change });

test('files the admin is not shown are counted and explained', () => {
	expect(note({ hiddenPrivateFiles: 3 })).toEqual({ key: 'hidden_only', count: 3 });
	expect(note({ hiddenPrivateFiles: 3, listed: 2, visible: 2 })).toEqual({ key: 'none', count: 3 });
});

test('a search or a type that leaves nothing says so, and never blames private chats', () => {
	expect(note({ hiddenPrivateFiles: 3, listed: 2, query: 'x' })).toEqual({ key: 'no_match', count: 3 });
	expect(note({ hiddenPrivateFiles: 3, kind: 'attachment' })).toEqual({ key: 'no_match', count: 3 });
	expect(note({ hiddenPrivateFiles: 3, query: '   ' })).toEqual({ key: 'hidden_only', count: 3 });
	expect(note({ listed: 4, visible: 1, query: 'x' })).toEqual({ key: 'none', count: 0 });
});

test('the owner is shown every file, so nothing is said to be hidden', () => {
	expect(note({ isOwner: true, hiddenPrivateFiles: 3 })).toEqual({ key: 'empty', count: 0 });
});

test('an older server, or a number that makes no sense, hides nothing', () => {
	for (const hiddenPrivateFiles of [undefined, null, -1, '3', 2.5, NaN]) expect(note({ hiddenPrivateFiles })).toEqual({ key: 'empty', count: 0 });
});

test('the screen asks with both filters and has its texts in every language', () => {
	const screen = readFileSync(new URL('./components/admin/StorageCenter.svelte', import.meta.url), 'utf8');
	expect(screen).toContain('storageListNote({ isOwner, hiddenPrivateFiles, listed: files.length, visible: visibleFiles.length, query, kind })');
	expect(screen).toContain('data.hiddenPrivateFiles');
	for (const key of ['private_hidden', 'private_hidden_only', 'empty'] as const) {
		expect(en.storage_center[key]).toBeTruthy();
		for (const other of [es, th]) expect(other.storage_center[key]).not.toBe(en.storage_center[key]);
	}
});
