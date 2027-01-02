import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { boardStore } from './boardStore';
import type { WhiteboardLayer } from './boardTypes';
import type { BoardElement } from './elementTypes';
import { createWhiteboardImageElement, mayWorkLater, orderForNew, stepAside, uploadWhiteboardImage } from './imageImports';
import { createDefaultWhiteboardLayer } from './layers';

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
		for (const status of [400, 403, 413, 507]) expect(await upload(async () => Response.json({ error: 'no' }, { status }))).toBe(false);
	});
	test('is not even sent when it is larger than the server takes', async () => {
		let sent = 0;
		globalThis.fetch = (async () => { sent += 1; return Response.json({}); }) as unknown as typeof fetch;
		const large = new File([new Uint8Array(10 * 1024 * 1024 + 1)], 'large.png');
		const error = await uploadWhiteboardImage('channel:room', large).catch((one) => one);
		expect([error.status, mayWorkLater(error), sent]).toEqual([413, false, 0]);
	});
});

describe('a new picture lands where one can see it', () => {
	const box = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
	const placed = (picture: ReturnType<typeof box>, ...others: ReturnType<typeof box>[]) => { stepAside(picture, others, { zoom: 1, width: 1280, height: 800 }); return picture; };
	const layer = (id: string, order: number, more = {}) => ({ ...createDefaultWhiteboardLayer(1), id, order, ...more }) as WhiteboardLayer;
	const pasted = (id: string, order: number) => layer(id, order, { kind: 'reference', locked: true });
	const thing = (layerId: string, more = {}) => ({ id: layerId, layerId, type: 'rect', fillColor: '#ff0000', opacity: 1, ...box(0, 0, 500, 500), ...more }) as unknown as BoardElement;
	const small = box(100, 100, 80, 80);

	test('a little aside of each one like it that is in its place', () => {
		const first = box(100, 100, 480, 360), second = placed(box(100, 100, 480, 360), first), third = placed(box(100, 100, 480, 360), first, second);
		expect([second, third]).toEqual([box(132, 132, 480, 360), box(164, 164, 480, 360)]);
		expect(placed(box(100, 100, 480, 270), box(100, 100.07, 480, 269.86))).toEqual(box(132, 132, 480, 270));
	});
	test('and in the middle on a larger or a smaller one, or when nothing is there', () => {
		expect(placed(box(300, 240, 80, 80), box(100, 100, 480, 360))).toEqual(box(300, 240, 80, 80));
		expect(placed(box(100, 100, 480, 360), box(300, 240, 80, 80))).toEqual(box(100, 100, 480, 360));
		expect(placed(box(100, 100, 480, 360), box(700, 100, 480, 360))).toEqual(box(100, 100, 480, 360));
	});
	test('and never far away, however many are there', () => {
		const many = Array.from({ length: 40 }, (_, nth) => box(100 + nth * 32, 100 + nth * 32, 480, 360));
		expect(placed(box(100, 100, 480, 360), ...many).x).toBeLessThan(100 + 480);
	});

	test('on a phone as well, however far somebody has zoomed in or out', () => {
		for (const zoom of [0.1, 1, 3, 8]) {
			const seen = { zoom, width: 390, height: 640 }, there: ReturnType<typeof box>[] = [];
			for (let nth = 0; nth < 12; nth++) {
				const next = box(39 / zoom, 164 / zoom, 312 / zoom, 312 / zoom);
				stepAside(next, there, seen);
				there.push(next);
			}
			const left = there.map(({ x }) => Math.round(x * zoom));
			expect([zoom, ...left.slice(0, 4)]).toEqual([zoom, 39, 71, 103, 135]);
			// More than half of it shows.
			expect(Math.max(...left)).toBeLessThanOrEqual(390 - 156);
		}
	});

	test('over the pictures before it, and under what is drawn', () => {
		const layers = [pasted('old', -2), pasted('older', -3), layer('main', 0), layer('more', 1)];
		const order = orderForNew(small, [thing('old', { type: 'image' })], layers, 1);
		expect(order).toBeGreaterThan(-2);
		expect(order).toBeLessThan(0);
		expect(orderForNew(small, [], [layer('main', 0)], 1)).toBeLessThan(0);
	});
	test('and over everything when a drawing would hide it', () => {
		const layers = [layer('main', 0), layer('sketch', 5)];
		expect(orderForNew(small, [thing('main')], layers, 1)).toBeGreaterThan(5);
		for (const seen of [thing('main', { fillColor: 'transparent' }), thing('main', { opacity: 0.4 }), thing('main', { width: 120 })]) expect(orderForNew(small, [seen], layers, 1)).toBeLessThan(0);
		expect(orderForNew(small, [thing('main')], [layer('main', 0, { visible: false }), layer('sketch', 5)], 1)).toBeLessThan(0);
	});
	test('from far away something small does not count as hiding it', () => {
		const picture = box(0, 0, 480, 300), layers = [layer('main', 0), layer('sketch', 5)];
		expect(orderForNew(picture, [thing('main', box(210, 120, 60, 60))], layers, 0.1)).toBeLessThan(0);
		expect(orderForNew(picture, [thing('main')], layers, 0.1)).toBeGreaterThan(5);
	});
	test('and no order comes out twice, which would leave it to the clock', () => {
		expect(orderForNew(small, [], [pasted('old', 0), layer('main', 0)], 1)).toBeLessThan(0);
	});

	test('as large as the screen allows, and in the shape it has', () => {
		const upload = { fileId: 'f', fileUrl: '/f', fileName: 'f', fileSize: 1, mimeType: 'image/png', naturalWidth: 4000, naturalHeight: 3000 };
		for (const [zoom, width, height] of [[1, 360, 560], [4, 360, 560], [0.1, 1280, 720], [1, 1280, 720]]) {
			const el = createWhiteboardImageElement(upload, { x: 50, y: 60, zoom }, width, height);
			expect(el.width * zoom).toBeLessThanOrEqual(width);
			expect(el.height * zoom).toBeLessThanOrEqual(height);
			expect(el.width / el.height).toBeCloseTo(4 / 3);
			expect(el.x + el.width / 2).toBeCloseTo(50 + width / zoom / 2);
		}
		expect(createWhiteboardImageElement(upload, { x: 0, y: 0, zoom: 1 }, 1280, 720).width).toBe(480);
	});
});
