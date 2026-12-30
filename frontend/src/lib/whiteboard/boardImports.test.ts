import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { boardStore } from './boardStore';
import { mayWorkLater, stepAside, uploadWhiteboardImage } from './imageImports';

// Regression: every pasted or dropped picture gets a layer of its own, locked so it can be drawn
// over. Once locked layers refused new content they refused that picture too, without a word:
// the file was uploaded and the board stayed empty.
describe('what is pasted or dropped lands on the locked layer made for it', () => {
	const doc = () => boardStore.getSnapshotDocument();
	const picture = (layerId: string) => ({ id: 'pic', type: 'image', src: '/x.png', x: 0, y: 0, width: 10, height: 10, layerId }) as never;
	let layerId = '';
	beforeEach(() => {
		boardStore.setBoardId('imports');
		boardStore.setDocument({ boardId: 'imports', version: 1, elements: [], layers: [] } as never);
		layerId = boardStore.addLayer({ name: 'Image', kind: 'reference', visible: true, locked: true, opacity: 1, order: -1 } as never).id;
	});

	test('the picture is there, on its own layer, which stays locked', () => {
		boardStore.placeImport(picture(layerId));
		expect(doc().elements.map((el) => [el.id, el.layerId])).toEqual([['pic', layerId]]);
		expect(doc().layers.find((layer) => layer.id === layerId)?.locked).toBe(true);
	});

	test('drawing on a locked layer is still refused', () => {
		boardStore.addElement(picture(layerId));
		expect(doc().elements).toEqual([]);
	});

	test('one undo takes the picture away', () => {
		boardStore.placeImport(picture(layerId));
		boardStore.undo();
		expect(doc().elements).toEqual([]);
	});
});

describe('a picture that could not be uploaded', () => {
	const realFetch = globalThis.fetch;
	afterEach(() => { globalThis.fetch = realFetch; });
	const upload = async (answer: () => Promise<Response>) => {
		globalThis.fetch = answer as unknown as typeof fetch;
		return uploadWhiteboardImage('channel:room', new File(['x'], 'x.png')).then(() => 'uploaded', mayWorkLater);
	};

	test('may work later when the server was away or busy, and not when it said no', async () => {
		expect(await upload(() => Promise.reject(new TypeError('Failed to fetch')))).toBe(true);
		for (const status of [408, 429, 500, 503]) expect(await upload(async () => new Response(null, { status }))).toBe(true);
		for (const status of [400, 403, 413]) expect(await upload(async () => Response.json({ error: 'no' }, { status }))).toBe(false);
	});
	test('is not even sent when it is larger than the server takes', async () => {
		let sent = 0;
		globalThis.fetch = (async () => { sent += 1; return Response.json({}); }) as unknown as typeof fetch;
		const large = new File([new Uint8Array(10 * 1024 * 1024 + 1)], 'large.png');
		const error = await uploadWhiteboardImage('channel:room', large).catch((one) => one);
		expect([error.status, mayWorkLater(error), sent]).toEqual([413, false, 0]);
	});
});

describe('a new picture lies behind the ones that are there', () => {
	const box = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
	const placed = (picture: ReturnType<typeof box>, ...others: ReturnType<typeof box>[]) => { stepAside(picture, others); return picture; };

	test('and sticks out from under a larger one', () => {
		const large = box(100, 100, 480, 360), small = placed(box(300, 240, 80, 80), large);
		expect(small.x + 80 >= 580 + 32 || small.y + 80 >= 460 + 32).toBe(true);
	});
	test('and from under each of several of its size', () => {
		const first = box(100, 100, 480, 360), second = placed(box(100, 100, 480, 360), first), third = placed(box(100, 100, 480, 360), first, second);
		expect([second, third]).toEqual([box(132, 132, 480, 360), box(164, 164, 480, 360)]);
	});
	test('and from under one of nearly its size', () => {
		const wide = box(100, 100.07, 480, 269.86), next = placed(box(100, 100, 480, 270), wide);
		expect(next).toEqual(box(132, 132, 480, 270));
	});
	test('and stays in the middle when it shows around the other, or nothing is there', () => {
		expect(placed(box(100, 100, 480, 360), box(300, 240, 80, 80))).toEqual(box(100, 100, 480, 360));
		expect(placed(box(100, 100, 480, 360), box(700, 100, 480, 360))).toEqual(box(100, 100, 480, 360));
	});
});
