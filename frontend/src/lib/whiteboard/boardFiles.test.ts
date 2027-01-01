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

const { boardFile, fetchPicture, isFileOf } = await import('./boardFiles');
const { preloadImage } = await import('./boardRenderer');
const { hydrateRasterLayer } = await import('./rasterLayers');

const FILE = '/api/whiteboard/boards/channel%3Aa/files/b';
const elsewhere = [
	`https://other.example${FILE}`, `//other.example${FILE}`, `\\\\other.example${FILE}`, `http://community.example${FILE}`,
	`https://community.example.other.example${FILE}`, `https://community.example@other.example${FILE}`,
	`https://community.example:8443${FILE}`, `http:other.example${FILE}`
];

describe('a picture that goes to another board or into a file', () => {
	const served = async (address: string, bytes: Uint8Array | string) => {
		const before = globalThis.fetch;
		// The server goes by the name, and that says nothing here.
		globalThis.fetch = (async (url: string) => { asked.push({ address: url, signIn: null }); return new Response(bytes as BodyInit, { headers: { 'content-type': 'application/octet-stream' } }); }) as never;
		try {
			return await fetchPicture(address);
		} finally {
			globalThis.fetch = before;
		}
	};
	const start = (...signs: (number | string)[]) => Uint8Array.from(signs.flatMap((sign) => typeof sign === 'number' ? [sign] : [...sign].map((one) => one.charCodeAt(0))));
	beforeEach(() => { asked.length = 0; });

	test('gets the name and the type of what it is', async () => {
		const kinds: [string, string, Uint8Array | string][] = [
			['picture.png', 'image/png', start(0x89, 'PNG', 13, 10, 26, 10)], ['picture.jpg', 'image/jpeg', start(0xff, 0xd8, 0xff, 0xe0)], ['picture.gif', 'image/gif', 'GIF89a...'],
			['picture.webp', 'image/webp', start('RIFF', 1, 2, 3, 4, 'WEBP')], ['picture.avif', 'image/avif', start(0, 0, 0, 28, 'ftypavif')], ['picture.svg', 'image/svg+xml', '<?xml version="1.0"?>\n<svg/>'], ['picture.svg', 'image/svg+xml', `<!--${'x'.repeat(9000)}--><svg viewBox="0 0 1 1"></svg>`],
			['picture.bmp', 'image/bmp', start('BM', 9, 9, 9, 9, 0, 0, 0, 0)], ['picture.tiff', 'image/tiff', start('II*', 0)]
		];
		for (const [name, type, bytes] of kinds) {
			const picture = await served(FILE, bytes);
			expect([picture?.name, picture?.type]).toEqual([name, type]);
		}
	});

	test('of a board is only what is stored for it', () => {
		for (const [address, is] of [[FILE, true], [`${SERVER}${FILE}`, false], [`${FILE}/../b`, false], [`${FILE}?a`, false], [FILE.replace('%3Aa', '%3Ab'), false], ['/uploads/one.png', false], ...elsewhere.map((one) => [one, false])] as [string, boolean][]) expect([address, isFileOf('channel:a', address)]).toEqual([address, is]);
	});

	test('anything else is not passed on, and not even asked for', async () => {
		for (const other of ['{"elements":[{"text":"<svg"}]}', '<html></html>', '<!DOCTYPE html><svg></svg>', '<p>nothing</p>', 'BM is a word', '']) expect(await served(FILE, other)).toBe(null);
		asked.length = 0;
		const inside = ['/api/whiteboard/boards/channel%3Aprivate/document', '/api/users', `/api/whiteboard/boards/a/files/../document`, '/api/whiteboard/boards/a/files/', '/uploads/../api/users'];
		for (const address of [...inside, ...elsewhere, 'data:image/png;base64,AA']) expect(await served(address, 'GIF89a')).toBe(null);
		expect(asked).toEqual([]);
		for (const address of [FILE, '/uploads/one.png']) expect((await served(address, 'GIF89a'))?.type).toBe('image/gif');
	});
});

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
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(asked.at(-1)).toEqual({ address: `${SERVER}${FILE}`, signIn: 'Bearer the-token' });
	});

	test('a picture whose address is no text keeps nobody from seeing the board, and is asked for nowhere', () => {
		const before = asked.length;
		for (const address of [[elsewhere[0]], [[elsewhere[0]]], { a: 1 }, 7, null, undefined, true]) expect(() => preloadImage(address as never)).not.toThrow();
		expect(asked.length).toBe(before);
	});
});

test('a paste that only says it is from this board brings no address from elsewhere', async () => {
	const { forBoard, putInClipboard, takeFromClipboard } = await import('./boardClipboard'), { boardStore } = await import('./boardStore');
	const picture = (id: string, src: string) => ({ id, type: 'image', src, layerId: 'layer-0', zIndex: 1, x: 0, y: 0, width: 9, height: 9 }) as never;
	const held = new Map<string, string>(), clipboard = { setData: (kind: string, value: string) => held.set(kind, value), getData: (kind: string) => held.get(kind) ?? '' } as unknown as DataTransfer;
	putInClipboard(clipboard, 'channel:a', { elements: [picture('any', FILE)], layers: [], selection: new Set(['any']) });
	const { board } = takeFromClipboard(clipboard)!, web = elsewhere[0];
	const pasted = async (...elements: never[]) => { const { elements: there, missing } = await forBoard({ board, elements }, 'channel:a'); return [there.map(({ id }) => id), missing]; };
	boardStore.setBoardId('channel:a');
	expect(await pasted(picture('mine', FILE), picture('theirs', web))).toEqual([['mine'], 1]);
	// One that is on the board already shows nobody anything new.
	boardStore.addElement(picture('there', web));
	expect(await pasted(picture('again', web))).toEqual([['again'], 0]);
	// Cut out here, and put back: it was on the board.
	putInClipboard(clipboard, 'channel:a', { elements: [picture('there', web)], layers: [], selection: new Set(['there']) });
	boardStore.deleteElements(['there']);
	expect(await pasted(picture('again', web))).toEqual([['again'], 0]);
	expect(await pasted(picture('other', elsewhere[1]))).toEqual([[], 1]);
	boardStore.forget('channel:a');
});

test('a busy server is asked again', async () => {
	const before = globalThis.fetch;
	let turns = 0;
	globalThis.fetch = (async () => (turns += 1) < 2 ? new Response('', { status: 429 }) : new Response('GIF89a')) as never;
	try {
		expect((await fetchPicture(FILE))?.type).toBe('image/gif');
	} finally {
		globalThis.fetch = before;
	}
	expect(turns).toBe(2);
});
