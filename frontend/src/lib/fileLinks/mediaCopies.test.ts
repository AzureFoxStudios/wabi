import { afterEach, beforeEach, expect, test } from 'bun:test';
import { dropDecrypted, filesOf, forgetMediaCopies, keepDecrypted, keptDecrypted, mediaCopiesForgotten } from './mediaCopies';
import { clearAuthSession } from '$lib/authSession';

const MB = 1024 * 1024;
const picture = (size: number) => new Blob([new Uint8Array(size)]);
const told: unknown[] = [];
const saved = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

beforeEach(() => {
	Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { serviceWorker: { controller: { postMessage: (data: unknown) => told.push(data) } } } });
	forgetMediaCopies();
	told.length = 0;
});
afterEach(() => { if (saved) Object.defineProperty(globalThis, 'navigator', saved); });

test('a decrypted picture is kept up to a limit, and the one used longest ago goes first', () => {
	for (const key of ['a', 'b', 'c', 'd']) keepDecrypted(key, `/uploads/${key}`, picture(24 * MB), mediaCopiesForgotten());
	expect(keptDecrypted('a')?.size).toBe(24 * MB);
	keepDecrypted('e', '/uploads/e', picture(20 * MB), mediaCopiesForgotten());
	expect(['a', 'b', 'c', 'd', 'e'].filter((key) => keptDecrypted(key))).toEqual(['a', 'c', 'd', 'e']);
	keepDecrypted('film', '/uploads/film', picture(25 * MB), mediaCopiesForgotten());
	expect(keptDecrypted('film')).toBeUndefined();
	dropDecrypted('a');
	expect(keptDecrypted('a')).toBeUndefined();
});

test('a deleted message takes the copies of its files along, wherever its address points', () => {
	const now = mediaCopiesForgotten();
	keepDecrypted('one', 'https://wabi.test/uploads/one.bin', picture(1), now);
	keepDecrypted('two', 'https://wabi.test/uploads/two.bin', picture(1), now);
	forgetMediaCopies(filesOf({ files: [{ fileUrl: '/uploads/one.bin?lk=1&le=5&ls=key' }, null] }));
	expect(keptDecrypted('one')).toBeUndefined();
	expect(keptDecrypted('two')).toBeDefined();
	// The key in a link is not handed on.
	expect(told).toEqual([{ type: 'wabi-clear-media-cache', paths: ['/uploads/one.bin'] }]);
	// What was being decrypted meanwhile is not kept.
	keepDecrypted('late', '/uploads/late.bin', picture(1), now);
	expect(keptDecrypted('late')).toBeUndefined();
});

test('a message without files, or with files of other sites, forgets nothing', () => {
	keepDecrypted('one', '/uploads/one.bin', picture(1), mediaCopiesForgotten());
	for (const message of [undefined, {}, { fileUrl: 'https://elsewhere.example/a.png' }]) forgetMediaCopies(filesOf(message));
	expect(keptDecrypted('one')).toBeDefined();
	expect(told).toEqual([]);
});

test('every sign-out forgets all copies', () => {
	keepDecrypted('one', '/uploads/one.bin', picture(1), mediaCopiesForgotten());
	clearAuthSession('https://wabi.test');
	expect(keptDecrypted('one')).toBeUndefined();
	expect(told).toEqual([{ type: 'wabi-clear-media-cache' }]);
});
