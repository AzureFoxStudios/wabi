import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import OpusRecorder from 'opus-recorder';
import { RelayAudioCapture } from './relayAudioCapture';

const savedStream = globalThis.MediaStream;
afterEach(() => { globalThis.MediaStream = savedStream; });
function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>(r => { resolve = r; });
	return { promise, resolve };
}
function fixture(initialize = Promise.resolve(), start = () => Promise.resolve()) {
	globalThis.MediaStream = class { constructor(public tracks: any[]) {} } as any;
	const sources: any[] = [];
	const recorders: any[] = [];
	const ctx = {
		createMediaStreamSource(stream: any) {
			const source = { stream, context: ctx, disconnected: 0, connect() {}, disconnect() { this.disconnected++; } };
			sources.push(source);
			return source;
		},
		createAnalyser: () => ({ getFloatTimeDomainData(heard: Float32Array) { heard.fill(ctx.loud); } }), loud: 0, currentTime: 0, sampleRate: 48_000
	} as any;
	const capture = new RelayAudioCapture(config => {
		const recorder = {
			config, initialize, started: 0, closed: 0, stopped: 0, records: false, ondataavailable: (_page: Uint8Array) => {}, onstart: () => {},
			async start(...args: any[]) { expect(args).toHaveLength(0); this.started++; await start(); this.records = true; this.onstart(); },
			/** What it has begun comes when `flushed` is called. */
			pause(flush?: boolean) { this.records = false; return flush ? new Promise<void>((resolve) => { this.flushed = resolve; }) : undefined; },
			flushed: () => {},
			resume() { this.records = true; },
			async stop() { this.stopped++; },
			async close() { if (this.stopped > this.closed) this.closed++; } // without stop() its encoder stays in memory
		};
		recorders.push(recorder);
		return recorder as any;
	});
	const emitted: number[] = [];
	const emit = (_page: Uint8Array, seq: number) => emitted.push(seq);
	const track = (id: string) => ({ id, kind: 'audio', readyState: 'live', stop() { throw new Error('borrowed track stopped'); } }) as any;
	return { ctx, capture, recorders, sources, emitted, emit, track };
}

describe('relay encoder source ownership', () => {
	test('actual dependency source selection uses supplied track, never a second microphone', async () => {
		const f = fixture();
		const screen = f.track('screen-audio');
		await f.capture.start(f.ctx, screen, f.emit);
		const receiver = { config: f.recorders[0].config, sourceNode: null };
		// Execute the installed implementation. Its getUserMedia fallback
		// would fail here: there is deliberately no navigator/mediaDevices.
		await (OpusRecorder.prototype as any).initSourceNode.call(receiver);
		expect((receiver.sourceNode as any).stream.tracks).toEqual([screen]);
		expect(f.recorders[0].config.maxFramesPerPage).toBe(2);
		f.capture.stop();
	});

	test('same track is idempotent; replacement closes old source and resets sequence', async () => {
		const f = fixture();
		const mic = f.track('selected-mic');
		await f.capture.start(f.ctx, mic, f.emit);
		await f.capture.start(f.ctx, mic, f.emit);
		expect(f.recorders).toHaveLength(1);
		const staleCallback = f.recorders[0].ondataavailable;
		staleCallback(new Uint8Array(1));
		await f.capture.start(f.ctx, f.track('replacement-mic'), f.emit);
		staleCallback(new Uint8Array(1));
		f.recorders[1].ondataavailable(new Uint8Array(1));
		expect(f.emitted).toEqual([0, 0]);
		expect(f.recorders[0].closed).toBeGreaterThan(0);
		f.capture.stop();
	});

	test('stop during worklet initialization resolves cancellation and disposes late encoder', async () => {
		const init = deferred();
		const f = fixture(init.promise);
		const ready = f.capture.start(f.ctx, f.track('mic'), f.emit);
		f.capture.stop();
		await ready;
		init.resolve();
		await Promise.resolve();
		expect(f.recorders[0].started).toBe(0);
		expect(f.recorders[0].closed).toBeGreaterThanOrEqual(2);
	});

	test('stop during start suppresses late callbacks and disconnects late source wiring', async () => {
		const start = deferred();
		const f = fixture(Promise.resolve(), () => start.promise);
		const ready = f.capture.start(f.ctx, f.track('mic'), f.emit);
		await Promise.resolve();
		const staleCallback = f.recorders[0].ondataavailable;
		f.capture.stop();
		await ready;
		staleCallback(new Uint8Array(1));
		start.resolve();
		await Promise.resolve();
		await Promise.resolve();
		expect(f.emitted).toEqual([]);
		expect(f.recorders[0].closed).toBeGreaterThanOrEqual(2);
	});

	test('the same voice in another shape: it changes when the one before has sent a whole piece, and what that one had begun comes first', async () => {
		const f = fixture(), mic = f.track('mic'), sent: [string, number, number, boolean][] = [];
		const as = (name: string) => (page: Uint8Array, seq: number, goesOn: boolean) => { sent.push([name, page[0], seq, goesOn]); };
		const page = (recorder: number, id: number) => f.recorders[recorder].ondataavailable(new Uint8Array([id]));
		const records = () => f.recorders.map((recorder) => recorder.records);
		await f.capture.start(f.ctx, mic, as('full'));
		page(0, 1);
		const ready = f.capture.start(f.ctx, mic, as('thin'), 'thin');
		page(0, 2); // the new one is not ready
		await ready;
		page(1, 10); // its header
		expect(records()).toEqual([true, false]);
		page(0, 3);
		expect(records()).toEqual([false, true]);
		page(1, 11);
		page(0, 4);
		f.recorders[0].flushed();
		for (let n = 0; n < 4; n++) await Promise.resolve();
		page(1, 12);
		expect(sent).toEqual([['full', 1, 0, false], ['full', 2, 1, false], ['full', 3, 2, false], ['full', 4, 3, false],
			['thin', 10, 0, true], ['thin', 11, 1, false], ['thin', 12, 2, false]]);
		expect(f.recorders.map((recorder) => recorder.closed > 0)).toEqual([true, false]);

		// Asked for the shape before while the next one is not in use yet: that one goes, and nothing else happens.
		await f.capture.start(f.ctx, mic, as('full'));
		await f.capture.start(f.ctx, mic, as('thin'), 'thin');
		page(1, 13);
		expect([sent.at(-1), records(), f.recorders[2].closed > 0]).toEqual([['thin', 13, 3, false], [false, true, false], true]);
		f.capture.stop();
	});

	test('another shape before the first one has begun: there is nothing to wait for', async () => {
		let made = 0;
		const f = fixture(Promise.resolve(), () => ++made === 1 ? new Promise(() => {}) : Promise.resolve()), mic = f.track('mic'), sent: [number, boolean][] = [];
		const first = f.capture.start(f.ctx, mic, f.emit);
		await Promise.resolve();
		await f.capture.start(f.ctx, mic, (_page, seq, goesOn) => { sent.push([seq, !!goesOn]); }, 'thin');
		await first;
		f.recorders[1].ondataavailable(new Uint8Array(1));
		expect([sent, f.recorders[1].records, f.recorders[0].closed > 0]).toEqual([[[0, false]], true, true]);
		f.capture.stop();
	});

	test('an encoder that does not finish what it has begun does not silence the one that takes over', async () => {
		const f = fixture(), mic = f.track('mic'), sent: number[] = [], emit = (page: Uint8Array) => { sent.push(page[0]); };
		const page = (recorder: number, id: number) => f.recorders[recorder].ondataavailable(new Uint8Array([id]));
		await f.capture.start(f.ctx, mic, emit);
		page(0, 1);
		await f.capture.start(f.ctx, mic, emit, 'thin');
		const timers = spyOn(globalThis, 'setTimeout');
		page(0, 2);
		page(1, 10);
		expect(sent).toEqual([1, 2]);
		(timers.mock.calls.at(-1)![0] as () => void)(); // it was waited for long enough
		timers.mockRestore();
		await new Promise((resolve) => setTimeout(resolve));
		expect([sent, f.recorders[0].closed > 0]).toEqual([[1, 2, 10], true]);
		f.capture.stop();
	});

	test('a thin voice leaves out the pieces in which nobody speaks, but only when that is certain', async () => {
		const f = fixture(), sent: (number | number[])[] = [];
		await f.capture.start(f.ctx, f.track('mic'), (page) => { sent.push(page.length > 1 ? [...page] : page[0]); }, 'thin');
		/** So many pieces, one after the other; which of them went out, and which of them together. */
		const pieces = (many: number, loud: number, apart = 0.12) => {
			sent.length = 0;
			for (let id = 1; id <= many; id++) {
				f.ctx.currentTime += apart;
				f.ctx.loud = loud;
				f.recorders[0].ondataavailable(new Uint8Array([id]));
			}
			return [...sent];
		};
		expect(pieces(4, 0)).toEqual([1, 2, 3, 4]); // the header, and a microphone that never gave anything may be broken
		expect(pieces(2, 0.5)).toEqual([1, 2]);
		expect(pieces(17, 0.001)).toEqual([8, 16]); // one a second, so that nobody takes them for gone
		expect(pieces(2, 0.5)).toEqual([[17, 1], 2]); // a word begins softly, in the piece before
		expect(pieces(3, 0.001)).toEqual([]);
		expect(pieces(3, 0.001, 0.4)).toEqual([[3, 1], 2, 3]); // the page was busy: nobody knows what is in them
		f.capture.stop();
	});

	test('a new shape that fails leaves the voice as it was, and stop in the middle of a change ends both', async () => {
		let made = 0;
		const f = fixture(Promise.resolve(), () => ++made === 2 ? Promise.reject(new Error('no encoder')) : made === 3 ? new Promise(() => {}) : Promise.resolve());
		const mic = f.track('mic'), closed = () => f.recorders.map((recorder) => recorder.closed > 0);
		await f.capture.start(f.ctx, mic, f.emit);
		await expect(f.capture.start(f.ctx, mic, f.emit, 'thin')).rejects.toThrow('no encoder');
		f.recorders[0].ondataavailable(new Uint8Array(1));
		expect([f.emitted, closed()]).toEqual([[0], [false, true]]);
		const ready = f.capture.start(f.ctx, mic, f.emit, 'thin');
		await Promise.resolve();
		f.capture.stop();
		await ready;
		for (const recorder of f.recorders) recorder.ondataavailable(new Uint8Array(1));
		expect([f.emitted, closed()]).toEqual([[0], [true, true, true]]);
	});

	test('initialization failure rejects honestly and releases owned nodes', async () => {
		const f = fixture(Promise.reject(new Error('worklet blocked')));
		await expect(f.capture.start(f.ctx, f.track('mic'), f.emit)).rejects.toThrow('worklet blocked');
		expect(f.sources[0].disconnected).toBeGreaterThan(0);
		expect(f.recorders[0].closed).toBeGreaterThan(0);
	});
});
