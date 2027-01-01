import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';

// A board as a file: all of it is in there, and loading it brings back what is missing and nothing else.

type Any = any;
const SERVER = 'https://here.test';
/** What the server has, by address. */
const files = new Map<string, string>();
/** `refused`: so many uploads fail first. */
let uploads = 0, refused = 0;
/** How many files were asked for. */
let asked = 0;
const at = (file: string, board = 'a') => `/api/whiteboard/boards/${board}/files/${file}`;
const urls = { ...await import('$lib/serverUrl') }, sessions = { ...await import('$lib/authSession') };
mock.module('$lib/serverUrl', () => ({ ...urls, getServerUrl: () => SERVER }));
mock.module('$lib/authSession', () => ({ ...sessions, getAuthToken: () => 'token', getGuestSessionId: () => null }));
mock.module('../fileLinks/fetchSigned', () => ({ fetchUpload: async (url: string) => {
	asked += 1;
	const held = files.get(url.replace(SERVER, ''));
	return held === undefined ? new Response('', { status: 404 }) : new Response(held, { headers: { 'content-type': 'application/octet-stream' } });
} }));
mock.module('./imageImports', () => ({ uploadWhiteboardImage: async (board: string, file: File) => {
	if (refused > 0) { refused -= 1; throw new Error('no line'); }
	const fileUrl = at(String(uploads += 1), board);
	files.set(fileUrl, await file.text());
	return { fileUrl, fileId: fileUrl.split('/').at(-1) };
} }));
globalThis.FileReader ??= class {
	result = '';
	onload = () => {};
	readAsDataURL(data: Blob) { void data.arrayBuffer().then((all) => { this.result = `data:${data.type};base64,${Buffer.from(all).toString('base64')}`; this.onload(); }); }
} as Any;

const { boardStore, setPatchListener } = await import('./boardStore');
const { forBoard } = await import('./boardClipboard');
const { loadBackup, makeBackup, readBackup } = await import('./boardBackup');
const { MAX_WHITEBOARD_LAYERS, saysWhatItHolds } = await import('./layers');

const thing = (id: string, more: Any = {}): Any => ({
	id, type: 'rect', x: 0, y: 0, width: 100, height: 40, rotation: 0, zIndex: 1, layerId: get(boardStore).activeLayerId, opacity: 1,
	strokeColor: '#111111', strokeWidth: 2, fillColor: 'transparent', createdBy: '', updatedAt: 1, locked: false, ...more
});
const open = (board: string) => { boardStore.setBoardId(board); boardStore.forget(board); };
const now = (): Any[] => get(boardStore).elements;
const layer = (id: string): Any => get(boardStore).layers.find((one) => one.id === id);
const painted = (id: string, assetUrl: string): Any => ({ id, name: id, mode: 'raster', assetUrl, assetId: assetUrl.split('/').at(-1), assetOffsetX: 7, order: 3 });

/** Nothing was too much, and nothing could not be read. */
const NONE = { held: 0, crowded: 0, unread: 0 };

/** A board with a shape, a picture and paint, as a file. */
async function backup() {
	files.set(at('dog'), 'GIF89a dog').set(at('paint'), 'GIF89a paint');
	boardStore.addLayer({ id: 'extra', name: 'Extra' });
	boardStore.addLayer(painted('paint', at('paint')));
	boardStore.addElement(thing('box', { x: 5, angle: 0.4 }));
	boardStore.addElement(thing('dog', { type: 'image', src: at('dog'), layerId: 'extra' }));
	boardStore.setCanvasBgColor('#123456');
	return makeBackup(boardStore.getDocument());
}

beforeEach(() => {
	files.clear();
	uploads = 0;
	open('a');
});

describe('a backup of a board', () => {
	test('has its pictures in it, and says how many it could not get', async () => {
		const { text, missing } = await backup();
		expect(missing).toBe(0);
		expect(JSON.parse(text).pictures).toEqual({ [at('dog')]: `data:image/gif;base64,${btoa('GIF89a dog')}`, [at('paint')]: `data:image/gif;base64,${btoa('GIF89a paint')}` });
		files.delete(at('dog'));
		expect((await makeBackup(boardStore.getDocument())).missing).toBe(1);
	});

	test('goes into another board on a server that has none of the pictures', async () => {
		const { text } = await backup();
		files.clear();
		open('b');
		expect(await loadBackup(readBackup(text)!, 'b')).toEqual({ added: 3, missing: 0, kept: 0, ...NONE });
		expect(now().map(({ id, x, angle, src, layerId }) => [id, x, angle, src && files.get(src), layerId])).toEqual([['box', 5, 0.4, undefined, get(boardStore).layers[0].id], ['dog', 0, undefined, 'GIF89a dog', 'extra']]);
		expect([files.get(layer('paint').assetUrl), layer('paint').assetOffsetX, saysWhatItHolds(layer('paint')), get(boardStore).canvasBgColor]).toEqual(['GIF89a paint', 7, true, '#123456']);
		boardStore.undo();
		expect([now(), layer('extra'), layer('paint')]).toEqual([[], undefined, undefined]);
	});

	test('brings back what is gone and leaves alone what is there', async () => {
		const { text } = await backup();
		boardStore.updateElement('box', { x: 900 });
		boardStore.deleteElements(['dog']);
		boardStore.addElement(thing('new'));
		boardStore.setCanvasBgColor('#ffffff');
		expect(await loadBackup(readBackup(text)!, 'a')).toEqual({ added: 1, missing: 0, kept: 0, ...NONE });
		expect(now().map(({ id, x }) => [id, x])).toEqual([['box', 900], ['new', 0], ['dog', 0]]);
		expect([files.get(now()[2].src), get(boardStore).canvasBgColor]).toEqual(['GIF89a dog', '#ffffff']);
		expect(await loadBackup(readBackup(text)!, 'a')).toEqual({ added: 0, missing: 0, kept: 0, ...NONE });
	});

	test('says what it cannot bring', async () => {
		const { text } = await backup(), old = JSON.stringify({ ...JSON.parse(text), pictures: undefined });
		files.delete(at('dog'));
		boardStore.updateLayer('paint', { assetUrl: at('later') });
		boardStore.deleteElements(['dog', 'box']);
		expect(await loadBackup(readBackup(old)!, 'a')).toEqual({ added: 1, missing: 1, kept: 1, ...NONE });
		expect([now().map(({ id }) => id), layer('paint').assetUrl]).toEqual([['box'], at('later')]);
	});

	test('counts what it cannot read, unless it is on the board', async () => {
		const { text } = await backup(), file = JSON.parse(text), far = thing('far', { x: 1e9 }), odd = thing('odd', { type: 'later' });
		boardStore.deleteElements(['box', 'dog']);
		const read = readBackup(JSON.stringify({ ...file, elements: [far, odd, odd] }))!;
		expect(await loadBackup(read, 'a')).toEqual({ added: 0, missing: 0, kept: 0, ...NONE, unread: 2 });
		boardStore.addElement(thing('far'));
		expect((await loadBackup(read, 'a') as Any).unread).toBe(1);
	});

	test('takes a picture that is in its address, also a large one, and gives it a file', async () => {
		const src = `data:image/gif;base64,${btoa(`GIF89a${'x'.repeat(300_000)}`)}`;
		boardStore.addElement(thing('inside', { type: 'image', src }));
		const { text, missing } = await makeBackup(boardStore.getDocument());
		open('b');
		expect([missing, await loadBackup(readBackup(text)!, 'b', { room: () => 5000 })]).toEqual([0, { added: 1, missing: 0, kept: 0, ...NONE }]);
		expect(now()[0].src).toBe(at('1', 'b'));
	});

	test('says so when a picture could not be loaded again', async () => {
		boardStore.addElement(thing('drawn', { type: 'image', src: 'data:image/svg+xml,%3Csvg%2F%3E' }));
		expect((await makeBackup(boardStore.getDocument())).missing).toBe(1);
	});

	test('fits in when there is no room for another layer', async () => {
		const { text } = await backup();
		open('b');
		while (get(boardStore).layers.length < MAX_WHITEBOARD_LAYERS) boardStore.addLayer({ name: 'more' });
		expect(await loadBackup(readBackup(text)!, 'b')).toEqual({ added: 2, missing: 0, kept: 0, ...NONE, crowded: 1 });
		expect([get(boardStore).layers.length, now()[1].layerId]).toEqual([MAX_WHITEBOARD_LAYERS, get(boardStore).activeLayerId]);
	});

	test('goes nowhere when another board was opened meanwhile', async () => {
		const { text } = await backup();
		open('b');
		const loading = loadBackup(readBackup(text)!, 'b');
		open('c');
		expect([await loading, now()]).toEqual([null, []]);
	});

	test('comes back once, also when it is loaded twice or somebody was faster', async () => {
		const { text } = await backup();
		open('b');
		const [one, two] = await Promise.all([1, 2].map(() => loadBackup(readBackup(text)!, 'b')));
		expect([one, two]).toEqual([{ added: 3, missing: 0, kept: 0, ...NONE }, { added: 0, missing: 0, kept: 1, ...NONE, held: 1 }]);
		expect([now().length, get(boardStore).layers.filter(({ id }) => id === 'paint').length]).toEqual([2, 1]);
	});

	test('is not begun when it does not fit, nor when the board is not there or may not be drawn on', async () => {
		const { text } = await backup(), sent = uploads;
		open('b');
		expect(await loadBackup(readBackup(text)!, 'b', { room: () => 900 })).toBe('full');
		expect(await loadBackup(readBackup(text)!, 'b', { may: () => false })).toBe(null);
		expect([uploads, now()]).toEqual([sent, []]);
		let may = true;
		const loading = loadBackup(readBackup(text)!, 'b', { may: () => may });
		may = false;
		expect([await loading, now()]).toEqual([null, []]);
	});

	test('is as good when it was made of a board that came out of one', async () => {
		const { text } = await backup();
		open('b');
		await loadBackup(readBackup(text)!, 'b');
		const again = await makeBackup(boardStore.getDocument());
		files.clear();
		open('c');
		expect([again.missing, await loadBackup(readBackup(again.text)!, 'c')]).toEqual([0, { added: 3, missing: 0, kept: 0, ...NONE }]);
		expect([files.get(now().find(({ id }) => id === 'dog').src), files.get(layer('paint').assetUrl)]).toEqual(['GIF89a dog', 'GIF89a paint']);
	});

	test('gets nothing from this server but pictures, and neither does a paste', async () => {
		const document = '/api/whiteboard/boards/channel%3Aprivate/document', secret = '{"elements":[{"type":"text","text":"for two people"}]}';
		files.set(document, secret).set(at('notes'), secret);
		const elements = [document, at('notes')].map((src, n) => thing(`n${n}`, { type: 'image', src })), sent = uploads;
		expect(await loadBackup(readBackup(JSON.stringify({ elements, layers: [painted('odd', document)] }))!, 'a')).toEqual({ added: 0, missing: 3, kept: 0, ...NONE });
		expect(await forBoard({ board: 1, elements }, 'a')).toEqual({ elements: [], missing: 2 });
		boardStore.addElement(elements[0]);
		const made = await makeBackup(boardStore.getDocument());
		expect([uploads - sent, made.missing, made.text.includes('for two people')]).toEqual([0, 1, false]);
	});

	test('does not lose a picture because the line broke for a moment', async () => {
		const { text } = await backup();
		open('b');
		refused = 2;
		expect(await loadBackup(readBackup(text)!, 'b')).toEqual({ added: 3, missing: 0, kept: 0, ...NONE });
	});

	test('does not go over the edge when others fill the board meanwhile', async () => {
		const { text } = await backup();
		open('b');
		let room = 1_000_000;
		const loading = loadBackup(readBackup(text)!, 'b', { room: () => room });
		room = 10;
		expect([await loading, now()]).toEqual(['full', []]);
	});

	test('fetches nothing more for somebody who left', async () => {
		const elements = Array.from({ length: 40 }, (_, nth) => thing(`p${nth}`, { type: 'image', src: at(`p${nth}`) }));
		for (const { src } of elements) files.set(src, 'GIF89a');
		open('b');
		const before = asked;
		expect(await loadBackup(readBackup(JSON.stringify({ elements, layers: [] }))!, 'b', { may: () => asked === before })).toBe(null);
		expect(asked - before).toBeLessThan(10);
		expect(now()).toEqual([]);
	});

	test('leaves out what would make it too large to be loaded, and says so', async () => {
		await backup();
		files.set(at('dog'), `GIF89a${'x'.repeat(100_000)}`);
		const { text, missing, large } = await makeBackup(boardStore.getDocument(), undefined, 50_000);
		expect([missing, large, Object.keys(JSON.parse(text).pictures), text.length < 50_000]).toEqual([1, true, [at('paint')], true]);
	});

	test('a shape without its layer does not go onto paint, where older apps show none', async () => {
		boardStore.addLayer(painted('mine', at('mine')));
		boardStore.setActiveLayerId('mine');
		await loadBackup(readBackup(JSON.stringify({ elements: [thing('lost', { layerId: 'nowhere' })], layers: [] }))!, 'a');
		expect(now()[0].layerId).not.toBe('mine');
	});

	test('needs nothing a page may not fetch, and asks no other server', async () => {
		const { text } = await backup(), asked: string[] = [], before = globalThis.fetch;
		const file = JSON.parse(text);
		file.elements.push(thing('inside', { type: 'image', src: `data:image/gif;base64,${btoa('GIF89a dog')}` }), thing('outside', { type: 'image', src: 'https://there.test/x.png' }), thing('broken', { type: 'image', src: at('broken') }));
		file.pictures[at('broken')] = 'data:image/png;base64,%%%';
		files.clear();
		open('b');
		globalThis.fetch = (async (url: string) => { asked.push(String(url)); throw new TypeError('blocked'); }) as Any;
		try {
			expect(await loadBackup(readBackup(JSON.stringify(file))!, 'b')).toEqual({ added: 4, missing: 2, kept: 0, ...NONE });
		} finally {
			globalThis.fetch = before;
		}
		expect([asked, files.get(now().find(({ id }) => id === 'inside').src)]).toEqual([[], 'GIF89a dog']);
	});

	test('is sent once when it is taken back and done again', async () => {
		const told: string[] = [], many = Array.from({ length: 60 }, (_, n) => thing(`n${n}`));
		setPatchListener((type) => { told.push(type); });
		await loadBackup(readBackup(JSON.stringify({ elements: many, layers: [] }))!, 'a');
		boardStore.undo();
		boardStore.redo();
		setPatchListener(null);
		expect([now().length, told]).toEqual([60, ['replace', 'delete', 'replace', 'replace']]);
	});

	test('has each thing once, and paint only where a layer is', () => {
		const odd = { ...painted('odd', at('odd')), assetOffsetX: 1e9, pixelWidth: -5, order: 1e300 };
		const { elements, layers } = readBackup(JSON.stringify({ elements: [thing('a'), thing('a', { x: 9 })], layers: [painted('one', at('1')), painted('one', at('2')), odd] }))!;
		expect([elements.length, layers.map(({ id }) => id)]).toEqual([1, ['one', 'odd']]);
		expect([layers[1].assetOffsetX, layers[1].pixelWidth, layers[1].order]).toEqual([undefined, undefined, 0]);
	});

	test('takes nothing else for one', () => {
		for (const text of ['', 'null', '[]', '{}', '{"elements":[]}', 'hello']) expect(readBackup(text)).toBe(null);
		const read = readBackup(JSON.stringify({ elements: [thing('a'), { type: 'script' }, null], layers: [null, 5, { id: 'x' }], canvasBgColor: 'url(x)', pictures: { a: 'https://there.test/x', b: 5 } }))!;
		expect([read.elements.map(({ id }) => id), read.layers.length, read.canvasBgColor, read.pictures.size]).toEqual([['a'], 1, undefined, 0]);
	});
});

test('a picture of a board is as sharp as it can be, and never cut off', async () => {
	const { onlySelected, pictureSize } = await import('./export');
	expect(pictureSize(100, 50)).toEqual({ scale: 2, width: 328, height: 228 });
	for (const [width, height] of [[24_000, 20_000], [100_000, 10], [4000, 4000]]) {
		const size = pictureSize(width, height);
		expect(size.width * size.height).toBeLessThanOrEqual(16_000_000);
		expect(Math.max(size.width, size.height)).toBeLessThanOrEqual(16_000);
		expect(size.width / size.scale).toBeCloseTo(width + 64, -2);
	}
	boardStore.addElement(thing('one'));
	boardStore.addElement(thing('two'));
	expect(onlySelected(boardStore.getDocument(), new Set(['two']))!.elements.map(({ id }) => id)).toEqual(['two']);
	boardStore.addLayer({ id: 'unseen', name: 'unseen' });
	boardStore.addElement(thing('three', { layerId: 'unseen' }));
	boardStore.setLayerVisible('unseen', false);
	expect(onlySelected(boardStore.getDocument(), new Set(['three']))).toBe(null);
});
