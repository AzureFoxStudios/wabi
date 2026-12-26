import { beforeEach, describe, expect, mock, test } from 'bun:test';

// A board's files come from its own server. Ordinary pictures from the web load as before.

const SERVER = 'https://community.example';
let token: string | null = 'the-token', session: string | null = null;
const urls = { ...await import('$lib/serverUrl') }, sessions = { ...await import('$lib/authSession') };
mock.module('$lib/serverUrl', () => ({ ...urls, getServerUrl: () => SERVER }));
mock.module('$lib/authSession', () => ({ ...sessions, getAuthToken: () => token, getGuestSessionId: () => session }));

const asked: Array<{ address: string; signIn: string | null }> = [];
globalThis.fetch = (async (address: string, init: RequestInit = {}) => {
	const headers = new Headers(init.headers);
	asked.push({ address, signIn: headers.get('Authorization') ?? headers.get('X-Session-Id') });
	return new Response('not there', { status: 404 });
}) as never;
class Picture extends EventTarget { src = ''; crossOrigin: string | null = null; }
Object.assign(globalThis, { Image: Picture });

const { boardFile } = await import('./boardFiles');
const { preloadImage } = await import('./boardRenderer');
const { hydrateRasterLayer } = await import('./rasterLayers');

const FILE = '/api/whiteboard/boards/channel%3Aa/files/b';
const elsewhere = [
	`https://other.example${FILE}`, `//other.example${FILE}`, `\\\\other.example${FILE}`, `http://community.example${FILE}`,
	`https://community.example.other.example${FILE}`, `https://community.example@other.example${FILE}`,
	`https://community.example:8443${FILE}`, `http:other.example${FILE}`
];

describe('files a board names', () => {
	beforeEach(() => { asked.length = 0; token = 'the-token'; session = null; });

	test('one of this server is asked for with the sign-in', () => {
		for (const address of [FILE, `${SERVER}${FILE}`]) expect(boardFile(address)).toEqual({ url: `${SERVER}${FILE}`, headers: { Authorization: 'Bearer the-token' } });
		token = null;
		session = 'a-guest';
		expect(boardFile(FILE)?.headers).toEqual({ 'X-Session-Id': 'a-guest' });
		session = null;
		expect(boardFile(FILE)?.headers).toEqual({});
	});

	test('any other address is no file of the board', () => {
		for (const address of [...elsewhere, 'data:image/png;base64,AA', 'blob:https://community.example/1', 'javascript:1', 'https://']) expect([address, boardFile(address)]).toEqual([address, null]);
	});

	test('the picture of a paint layer is not even asked for elsewhere', async () => {
		const layer = (assetUrl: string, n: number) => ({ id: `paint-${n}`, mode: 'raster', assetId: 'x', assetUrl }) as never;
		for (const [n, address] of elsewhere.entries()) await expect(hydrateRasterLayer('channel:a', layer(address, n))).rejects.toThrow();
		expect(asked).toEqual([]);
		await hydrateRasterLayer('channel:a', layer(FILE, 99)).catch(() => {});
		expect(asked).toEqual([{ address: `${SERVER}${FILE}`, signIn: 'Bearer the-token' }]);
	});

	test('a picture from the web loads as any picture does', async () => {
		for (const address of elsewhere) preloadImage(address);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(asked.filter(({ signIn }) => signIn)).toEqual([]);
		preloadImage(FILE);
		expect(asked.at(-1)).toEqual({ address: `${SERVER}${FILE}`, signIn: 'Bearer the-token' });
	});

	test('a picture whose address is no text keeps nobody from seeing the board, and is asked for nowhere', () => {
		const before = asked.length;
		for (const address of [[elsewhere[0]], [[elsewhere[0]]], { a: 1 }, 7, null, undefined, true]) expect(() => preloadImage(address as never)).not.toThrow();
		expect(asked.length).toBe(before);
	});
});
