import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';

let encrypts = true;
const sealing: File[] = [];
mock.module('$lib/e2ee', () => ({
	encryptAttachmentForChannel: async (_channel: string, file: File) => {
		sealing.push(file);
		return encrypts ? { file: new File(['sealed'], 'e2ee-1.wabi'), metadata: { scheme: 'dm-e2ee-v1', iv: 'iv', fileId: 'f' }, originalName: file.name } : null;
	}
}));
mock.module('$lib/authSession', () => ({ getAuthToken: () => 'token' }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => 'https://wabi.test' }));
mock.module('$lib/fileLinks/uploadLinks', () => ({ uploadNameOf: (path: string) => path.replace('/uploads/', '') }));
const { addSmallCopy, makeSmallCopy, mayGetSmallCopy, moves, smallSize } = await import('./smallCopy');

const asked: { url: string; body: string; token: string }[] = [];
let status = 200;
const realFetch = globalThis.fetch;
beforeEach(() => {
	encrypts = true; status = 200; sealing.length = 0; asked.length = 0;
	globalThis.fetch = (async (url: string, init: { body: Blob; headers: Record<string, string> }) => {
		asked.push({ url, body: await init.body.text(), token: init.headers.Authorization });
		return new Response('{}', { status });
	}) as unknown as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });

const photo = (encrypted: boolean) => ({ file: new File(['photo'], 'a.jpg', { type: 'image/jpeg' }), fileUrl: '/uploads/a.jpg', channelId: 'room', encrypted });
const made = async () => ({ blob: new Blob(['small'], { type: 'image/webp' }), width: 960, height: 640 });

test('a readable photo gets a readable copy', async () => {
	expect(await addSmallCopy(photo(false), made)).toEqual({ width: 960, height: 640 });
	expect(asked).toEqual([{ url: 'https://wabi.test/api/upload/small/a.jpg?width=960&height=640', body: 'small', token: 'Bearer token' }]);
	expect(sealing).toHaveLength(0);
});

test('the copy of an encrypted photo is encrypted, and the server is not told its size', async () => {
	expect(await addSmallCopy(photo(true), made)).toMatchObject({ width: 960, height: 640, encryption: { fileId: 'f' } });
	expect(asked).toEqual([{ url: 'https://wabi.test/api/upload/small/a.jpg', body: 'sealed', token: 'Bearer token' }]);
	// The chat no longer encrypts: nothing readable is sent for a photo that was.
	encrypts = false;
	asked.length = 0;
	expect(await addSmallCopy(photo(true), made)).toBeUndefined();
	expect(asked).toHaveLength(0);
});

test('without a copy the photo still goes', async () => {
	for (const make of [async () => null, async () => { throw new Error('no memory'); }]) expect(await addSmallCopy(photo(false), make)).toBeUndefined();
	expect(asked).toHaveLength(0);
	status = 404;
	expect(await addSmallCopy(photo(false), made)).toBeUndefined();
	globalThis.fetch = (async () => { throw new TypeError('offline'); }) as unknown as typeof fetch;
	expect(await addSmallCopy(photo(false), made)).toBeUndefined();
	const stopped = new AbortController();
	stopped.abort();
	expect(await addSmallCopy({ ...photo(false), signal: stopped.signal }, made)).toBeUndefined();
	// Nothing to gain: no picture, or a small one.
	expect(await makeSmallCopy(new File([new Uint8Array(900_000)], 'a.pdf', { type: 'application/pdf' }))).toBeNull();
	expect(await makeSmallCopy(photo(false).file)).toBeNull();
});

test('the longest edge is 960, and nothing is made larger', () => {
	expect(smallSize(4000, 3000)).toEqual({ width: 960, height: 720 });
	expect(smallSize(3000, 4000)).toEqual({ width: 720, height: 960 });
	expect(smallSize(300, 200)).toEqual({ width: 300, height: 200 });
	expect(smallSize(20000, 3)).toEqual({ width: 960, height: 1 });
});

test('a moving picture is told from a still one', () => {
	const bytes = (...parts: (string | number[])[]) => new Uint8Array(parts.flatMap((part) => (typeof part === 'string' ? [...part].map((c) => c.charCodeAt(0)) : part)));
	const size = [0, 0, 0, 0];
	expect(moves(bytes('RIFF', size, 'WEBP', 'VP8X', size, [2]))).toBe(true);
	expect(moves(bytes('RIFF', size, 'WEBP', 'VP8X', size, [16]))).toBe(false);
	expect(moves(bytes('RIFF', size, 'WEBP', 'VP8 ', size, [2]))).toBe(false);
	const png = [0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10], chunk = (kind: string, length: number) => bytes([0, 0, 0, length], kind, new Array(length + 4).fill(0));
	const all = (...parts: Uint8Array[]) => new Uint8Array(parts.flatMap((part) => [...part]));
	expect(moves(all(new Uint8Array(png), chunk('IHDR', 13), chunk('acTL', 8), chunk('IDAT', 5)))).toBe(true);
	expect(moves(all(new Uint8Array(png), chunk('IHDR', 13), chunk('IDAT', 5), chunk('acTL', 8)))).toBe(false);
	expect(moves(bytes(size, 'ftypavis'))).toBe(true);
	expect(moves(bytes(size, 'ftypavif'))).toBe(false);
	expect(moves(new Uint8Array([0xff, 0xd8, 0xff]))).toBe(false);
});

test('the composer says what previews tell the server for exactly the files that may get one', () => {
	const large = 200 * 1024;
	expect(mayGetSmallCopy({ type: 'image/jpeg', size: large })).toBe(true);
	expect(mayGetSmallCopy({ type: 'image/PNG', size: large })).toBe(true);
	expect(mayGetSmallCopy({ type: 'image/jpeg', size: 1024 })).toBe(false);
	expect(mayGetSmallCopy({ type: 'image/gif', size: large })).toBe(false);
	expect(mayGetSmallCopy({ type: 'application/pdf', size: large })).toBe(false);
	const composer = readFileSync(new URL('./ChatComposer.svelte', import.meta.url), 'utf8');
	expect(composer).toContain("privacyStateFor(privacyInput) === 'experimental-encryption' && selectedFiles.some(mayGetSmallCopy)");
	const { photo_preview_notice: words } = JSON.parse(readFileSync(new URL('../../i18n/locales/en.json', import.meta.url), 'utf8')).chat.compose;
	expect(words).toContain('which of these files are photos, and who opens a photo in full and when');
	expect(words).toContain('not independently verified');
	expect(words).not.toMatch(/end-to-end|secure|private|cannot|can't/i);
});
