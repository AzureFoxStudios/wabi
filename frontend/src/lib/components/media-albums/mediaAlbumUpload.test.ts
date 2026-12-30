import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

// An album file (gallery, media album, game screenshot, or a file dropped on an album
// announcement) is an ordinary attachment of its room. /api/upload is for server branding,
// admins only, and refused every member who used one of those screens.

let server = 'https://wabi.test', token = 'test-token';
mock.module('$lib/authSession', () => ({ getAuthToken: () => token, getGuestSessionId: () => null, sameSignIn: (a: string, b: string) => a.split('.')[0] === b.split('.')[0] }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => server }));
mock.module('$lib/composerDraftState', () => ({ composerDraftRealm: () => 'realm' }));
mock.module('$lib/groupAccess', () => ({ captureGroupAccess: () => () => true }));
mock.module('$lib/api/authRefresh', () => ({ tryRefresh: async () => true }));

let copied: Array<{ fileUrl: string; channelId: string; encrypted: boolean }> = [];
/** Runs while a copy is being made. */
let making: () => unknown = () => {};
mock.module('$lib/components/chat/smallCopy', () => ({
	makeSmallCopy: async () => { await making(); return { blob: new Blob(['s']), width: 9, height: 6 }; },
	addSmallCopy: async ({ file, fileUrl, channelId, encrypted }: { file: File; fileUrl: string; channelId: string; encrypted: boolean }, make: (file: File) => Promise<unknown>) => {
		if (await make(file)) copied.push({ fileUrl, channelId, encrypted });
	}
}));

let requests: Array<{ path: string; body?: Record<string, unknown> }> = [];
let refuse: { status: number; error: string } | null = null;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
(globalThis as { fetch: unknown }).fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
	const path = new URL(String(input)).pathname;
	requests.push({ path, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
	if (path.endsWith('/init')) return refuse ? json({ error: refuse.error }, refuse.status) : json({ uploadId: 'u1', uploadToken: 't', uploadedBytes: 0 });
	if (path.endsWith('/chunk')) return json({ uploadedBytes: (init?.body as Blob).size });
	return json({ fileUrl: '/uploads/u1.png' });
};

const { uploadAlbumFile } = await import('./mediaAlbumUpload');
const picture = () => new File(['bytes'], 'cat.png', { type: 'image/png' });

describe('uploading a file into a room album', () => {
	beforeEach(() => { requests = []; refuse = null; copied = []; making = () => {}; server = 'https://wabi.test'; token = 'test-token'; });

	test('names the room and uses the attachment route a member may use', async () => {
		expect(await uploadAlbumFile('ch_gallery', picture())).toEqual({ fileUrl: '/uploads/u1.png', fileName: 'cat.png', fileSize: 5, mimeType: 'image/png' });
		expect(requests.map((request) => request.path)).toEqual(['/api/upload/resumable/init', '/api/upload/resumable/chunk', '/api/upload/resumable/complete']);
		expect(requests[0].body).toMatchObject({ channelId: 'ch_gallery', forAlbum: true, fileName: 'cat.png' });
		expect(copied).toEqual([{ fileUrl: '/uploads/u1.png', channelId: 'ch_gallery', encrypted: false }]);
	});

	test('a small copy goes nowhere when the server changed while it was made', async () => {
		let here = true;
		making = () => { here = false; };
		await uploadAlbumFile('ch_gallery', picture(), () => here);
		expect(copied).toEqual([]);
	});

	test('nobody has to ask for that: it holds for every caller, and a renewed sign-in is still the same one', async () => {
		making = () => { server = 'https://other.test'; };
		await uploadAlbumFile('ch_gallery', picture());
		expect(copied).toEqual([]);
		server = 'https://wabi.test';
		making = () => { token = 'somebody-else'; };
		await uploadAlbumFile('ch_gallery', picture(), () => true);
		expect(copied).toEqual([]);
		token = 'mira.1';
		making = () => { token = 'mira.2'; };
		await uploadAlbumFile('ch_gallery', picture());
		expect(copied.length).toBe(1);
	});

	test('a copy that is never finished does not keep the work out of its album', async () => {
		making = () => new Promise(() => {});
		expect((await uploadAlbumFile('ch_gallery', picture(), undefined, undefined, 5)).fileUrl).toBe('/uploads/u1.png');
		expect(copied).toEqual([]);
	});

	test("a refusal keeps the server's own words", async () => {
		refuse = { status: 403, error: 'Guests cannot upload files' };
		await expect(uploadAlbumFile('ch_gallery', picture())).rejects.toThrow('Guests cannot upload files');
		expect(copied).toEqual([]);
	});

	test('without a room nothing is sent', async () => {
		await expect(uploadAlbumFile('', picture())).rejects.toThrow('room');
		expect(requests).toEqual([]);
	});
});

test('only admin screens use the branding upload route', () => {
	const src = join(import.meta.dir, '..', '..');
	const users: string[] = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) walk(path);
			else if (/\.(ts|svelte)$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) && /\/api\/upload[`'"]/.test(readFileSync(path, 'utf8'))) users.push(relative(src, path));
		}
	};
	walk(src);
	// The map editor is shown to admins and the owner alone, and a place belongs to the whole
	// server rather than to a room, so its artwork stays on this route.
	expect(users.sort()).toEqual(['addons/server-map/MapWorkspace.svelte', 'adminBrandingUpload.ts', 'components/settings/admin/BrandingSettings.svelte']);
});
