import { beforeEach, describe, expect, mock, test } from 'bun:test';

// A selection of hundreds of things moves as one event, and a board counts as saved only
// when the server says so (audit closing, 24 December 2026).

type Payload = { boardId: string; patch?: any; document?: any };
const sent: Array<[string, Payload]> = [];
const heard = new Map<string, Array<(payload: unknown) => void>>();
const socket = {
	emit: (event: string, payload: Payload) => void sent.push([event, payload]),
	on: (event: string, run: (payload: unknown) => void) => void heard.set(event, [...(heard.get(event) ?? []), run]),
	off() {}
};
const store = (value: unknown) => ({ subscribe: (run: (value: unknown) => void) => { run(value); return () => {}; } });
mock.module('$lib/socket-manager', () => ({ getSocket: () => socket, socket: store(socket), connected: store(true), currentUser: store({ dbUserId: 1 }) }));
mock.module('$lib/tauri-platform', () => ({ isTauriRuntime: () => false }));
mock.module('$lib/api/channelAccess', () => ({ channelJoinSettled: async () => {} }));
const { emitUpdatePatch, applyRemotePatch } = await import('./boardSync');
const { saveWhiteboardSnapshot } = await import('./boardSocket');
const { boardStore, setPatchListener } = await import('./boardStore');
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const patches = () => sent.filter(([event]) => event === 'whiteboard:patch').map(([, payload]) => payload.patch);
const saves = () => sent.filter(([event]) => event === 'whiteboard:snapshot').map(([, payload]) => payload.document);
const answer = (event: string, payload: unknown) => heard.get(event)?.forEach((run) => run(payload));

describe('boards under load', () => {
	beforeEach(() => { sent.length = 0; });

	test('three hundred moved things are one event, and arrive whole', async () => {
		for (let step = 1; step <= 5; step++) for (let n = 0; n < 300; n++) emitUpdatePatch('channel:a', `e${n}`, { x: step * n });
		await wait(80);
		expect(patches()).toHaveLength(1);
		boardStore.setBoardId('channel:a');
		boardStore.setDocument({ boardId: 'channel:a', version: 1, layers: [], elements: Array.from({ length: 300 }, (_, n) => ({ id: `e${n}`, type: 'rect', x: -1, y: 0, width: 1, height: 1 })) } as never);
		applyRemotePatch({ patch: patches()[0] });
		const moved = boardStore.getSnapshotDocument().elements as Array<{ id: string; x: number }>;
		expect(moved.map((one) => one.x)).toEqual(Array.from({ length: 300 }, (_, n) => 5 * n));
	});

	test('no event is larger than the server takes', async () => {
		const points = 'x'.repeat(20_000);
		for (let n = 0; n < 20; n++) emitUpdatePatch('channel:a', `s${n}`, { points });
		await wait(80);
		expect(Math.max(...patches().map((patch) => JSON.stringify(patch).length))).toBeLessThan(128 * 1024);
		expect(patches().flatMap((patch) => [patch.id, ...(patch.more ?? []).map((one: { id: string }) => one.id)])).toHaveLength(20);
	});

	test('a refused save is sent again until it is confirmed', async () => {
		const document = { boardId: 'channel:a', version: 1 } as never;
		saveWhiteboardSnapshot('channel:a', document);
		answer('whiteboard:ack', { boardId: 'channel:a', patchId: '', version: 1 });
		answer('whiteboard:error', { boardId: 'channel:a', code: 'RATE_LIMITED' });
		await wait(3100);
		expect(saves()).toEqual([document, document]);
		answer('whiteboard:ack', { boardId: 'channel:a', patchId: null, version: 2 });
		answer('whiteboard:error', { boardId: 'channel:a', code: 'RATE_LIMITED' });
		await wait(3100);
		expect(saves()).toHaveLength(2);
	}, 10_000);

	test('stepping back takes only what this person drew, and others see it at once', async () => {
		const rect = (id: string, x = 0) => ({ id, type: 'rect', x, y: 0, width: 1, height: 1 }) as never;
		const ids = () => boardStore.getSnapshotDocument().elements.map((one) => one.id).sort();
		boardStore.setBoardId('channel:b');
		boardStore.setDocument({ boardId: 'channel:b', version: 1, layers: [], elements: [] } as never);
		boardStore.addElement(rect('mine-1'));
		boardStore.addElement(rect('mine-2'));
		applyRemotePatch({ patch: { op: 'create', element: rect('hers') } });
		// Her save arrives as a whole board.
		boardStore.setDocument({ ...boardStore.getSnapshotDocument(), version: 2 });
		const heardHere: string[] = [];
		setPatchListener((type, payload) => heardHere.push(`${type}:${JSON.stringify((payload as { ids?: string[] }).ids ?? (payload as { id?: string }).id ?? null)}`));
		boardStore.undo();
		expect(ids()).toEqual(['hers', 'mine-1']);
		expect(heardHere[0]).toBe('delete:["mine-2"]');
		applyRemotePatch({ patch: { op: 'delete', ids: ['mine-1'] } });
		boardStore.redo();
		expect(ids()).toEqual(['hers', 'mine-2']);
		boardStore.undo(); boardStore.undo();
		expect(ids()).toEqual(['hers']);
		setPatchListener(null);
	});

	test('stepping back keeps what was painted since, and the layers of others', () => {
		const layers = () => boardStore.getSnapshotDocument().layers!.map(({ id, assetUrl }) => [id, assetUrl ?? null]);
		const picture = (name: string) => ({ mode: 'raster' as const, assetId: name, assetUrl: `/${name}` });
		boardStore.setBoardId('channel:c');
		boardStore.setDocument({ boardId: 'channel:c', version: 1, layers: [{ id: 'paint', name: 'Paint', order: 0, ...picture('one') }], elements: [] } as never);
		boardStore.addElement({ id: 'mine', type: 'rect', x: 0, y: 0, width: 1, height: 1 } as never);
		boardStore.setLayerPicture('channel:c', 'paint', picture('two'));
		boardStore.undo();
		expect(layers()).toEqual([['paint', '/two']]);
		applyRemotePatch({ patch: { op: 'layer:create', layer: { id: 'hers', name: 'Hers', order: 1 } } });
		applyRemotePatch({ patch: { op: 'layer:update', id: 'paint', changes: picture('three') } });
		boardStore.redo();
		expect(layers()).toEqual([['paint', '/three'], ['hers', null]]);
	});
});
