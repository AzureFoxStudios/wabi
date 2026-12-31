import { afterAll, beforeEach, expect, test } from 'bun:test';
import { PictureReceiver } from './pictureReceiver';
import type { ReassembledFrame } from './pictureWire';

/** What went into the decoder, and what came out on the screen. */
let decoded: number[] = [], painted: number[] = [];
class Decoder {
	decodeQueueSize = 0;
	constructor(private readonly on: { output(picture: unknown): void }) {}
	configure() {}
	close() {}
	decode({ data: [seq], timestamp }: { data: Uint8Array; timestamp: number }) {
		decoded.push(seq);
		this.on.output({ seq, timestamp, displayWidth: 640, displayHeight: 360, close() {} });
	}
}
const before = Object.fromEntries(['VideoEncoder', 'VideoDecoder', 'VideoFrame', 'EncodedVideoChunk', 'document'].map((name) => [name, (globalThis as any)[name]]));
Object.assign(globalThis, {
	VideoEncoder: class {}, VideoFrame: class {}, VideoDecoder: Decoder,
	EncodedVideoChunk: class { constructor(init: object) { Object.assign(this, init); } },
	document: { createElement: () => ({
		getContext: (kind: string) => (kind === '2d' ? { drawImage: ({ seq }: { seq: number }) => painted.push(seq) } : {}),
		captureStream: () => ({ getTracks: () => [] })
	}) }
});
afterAll(() => Object.assign(globalThis, before));
beforeEach(() => { decoded = []; painted = []; });

const picture = (seq: number, keyFrame = false, again = false): ReassembledFrame =>
	({ frame: new Uint8Array([seq]), codec: 'vp8', width: 640, height: 360, keyFrame, again, source: 'camera', seq });
function receiver(waitMs = 0) {
	const asked: number[] = [], shown: unknown[] = [];
	let now = 1000;
	const one = new PictureReceiver({ waitMs, giveUpMs: 1500, needFull: () => asked.push(now), forgetPieces() {}, show: (stream) => shown.push(stream), countDecoded() {}, fail(error) { throw error; } });
	return { one, asked, shown, come: (frame: ReassembledFrame, after = 20) => one.push(frame, now += after), wait: (ms: number) => one.play(now += ms) };
}

test('pictures that overtook each other on the way are shown in their order, and nobody asks for anything', () => {
	const { come, asked } = receiver();
	for (const seq of [0, 1, 3, 2, 5, 4, 6]) come(picture(seq, seq === 0), 5);
	expect(decoded).toEqual([0, 1, 2, 3, 4, 5, 6]);
	expect(asked).toEqual([]);
});

test('after a picture was lost it asks for a full one and shows nothing broken until then', () => {
	const { come, wait, asked } = receiver();
	for (const seq of [0, 1, 3, 4]) come(picture(seq, seq === 0));
	wait(300);
	expect(asked.length).toBeGreaterThan(0);
	expect(decoded).toEqual([0, 1]);
	come(picture(5, true));
	come(picture(6));
	expect(decoded).toEqual([0, 1, 5, 6]);
});

test('whoever comes in the middle asks at once', () => {
	const { come, asked } = receiver();
	come(picture(40));
	expect([asked.length, decoded.length]).toEqual([1, 0]);
});

test('a full picture that comes late is no new beginning; a camera that starts again is', () => {
	const { come } = receiver();
	for (const seq of [0, 1, 2]) come(picture(seq, seq === 0));
	come(picture(5, true));
	come(picture(4, true)); // overtaken
	come(picture(6));
	expect(decoded).toEqual([0, 1, 2, 5, 6]);
	come(picture(0, true), 5000);
	come(picture(1));
	expect(decoded.slice(5)).toEqual([0, 1]);
});

test('a still screen sent once more is shown to whoever has none, and never in place of the sharper one', () => {
	const row = [picture(0, true), picture(1), picture(2, true, true), picture(3, false, true), picture(4)];
	const first = receiver();
	for (const frame of row) first.come(frame);
	expect(decoded).toEqual([0, 1, 2, 3, 4]);
	expect(painted).toEqual([0, 1, 4]);
	painted = [];
	const later = receiver();
	for (const frame of row.slice(2)) later.come(frame);
	expect(painted).toEqual([2, 3, 4]);
});

test('after a pause because of a weak line it goes on with a full picture in the same place', () => {
	const { one, come, shown } = receiver();
	come(picture(0, true));
	one.rest();
	come(picture(1));
	expect(decoded).toEqual([0]);
	come(picture(2, true));
	expect(decoded).toEqual([0, 2]);
	expect(shown).toHaveLength(1);
});
