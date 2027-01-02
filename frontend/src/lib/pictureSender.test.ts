import { afterAll, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { aMoment, inBrowser, LinuxAppVideo, MadeUpStream } from '../../test/linuxAppVideo';
import type { PictureSender as Sender, PictureSenderHost } from './pictureSender';
import type { WabidbMediaEnvelope } from './pictureWire';
import { STEPS, type PictureKind } from './pictureBrake';

/** Made-up time; `tick` is the clock of the last sender. */
let now = 0, tick = () => {};
const time = spyOn(performance, 'now').mockImplementation(() => now);
mock.module('./pictureClock', () => ({ startPictureClock: (run: () => void) => { tick = run; return { every() {}, stop() {} }; } }));
const { PictureSender, sizeFor } = await import('./pictureSender');

/** The encoder of a computer that is as slow as the test wants: `wait` pictures stay in it, `swallow` never come out. */
const encoder = { wait: false, swallow: (_n: number) => false, full: [] as boolean[], open: [] as (() => void)[] };
class Encoder {
	static isConfigSupported = async () => ({ supported: true });
	constructor(private readonly on: { output(chunk: unknown): void }) {}
	get encodeQueueSize() { return encoder.open.length; }
	configure() {}
	close() {}
	encode(frame: { timestamp: number }, { keyFrame }: { keyFrame: boolean }) {
		const n = encoder.full.push(keyFrame) - 1;
		if (encoder.swallow(n)) return;
		const out = () => this.on.output({ type: keyFrame ? 'key' : 'delta', timestamp: frame.timestamp, byteLength: 4, copyTo() {} });
		if (encoder.wait) encoder.open.push(out); else out();
	}
}
const source = { width: 1280, height: 720, frames: 0 };
const video = { play: async () => {}, getVideoPlaybackQuality: () => ({ totalVideoFrames: source.frames }), get videoWidth() { return source.width; }, get videoHeight() { return source.height; } };
/** What a canvas shows: nothing before something is drawn on it, and nothing again when its size changes. A camera that was let go is black. */
type Drawn = { shows: string };
const drawn: string[] = [];
function canvas(): Drawn {
	const size = { width: 0, height: 0 }, on: Drawn = { shows: 'nothing', ...{ getContext: () => ({ drawImage: (from: any) => { on.shows = from.srcObject.getTracks().some((track: any) => track.readyState === 'ended') ? 'black' : 'the picture'; } }) } };
	for (const side of ['width', 'height'] as const) Object.defineProperty(on, side, { get: () => size[side], set: (points: number) => { size[side] = points; on.shows = 'nothing'; } });
	return on;
}
const before = { VideoEncoder: (globalThis as any).VideoEncoder, VideoFrame: (globalThis as any).VideoFrame, document: (globalThis as any).document };
Object.assign(globalThis, {
	VideoEncoder: Encoder,
	VideoFrame: class { timestamp: number; constructor(from: Drawn, { timestamp }: { timestamp: number }) { this.timestamp = timestamp; drawn.push(from.shows); } close() {} },
	document: { hidden: false, createElement: (name: string) => (name === 'video' ? { ...video, get videoWidth() { return source.width; }, get videoHeight() { return source.height; } } : canvas()) }
});
afterAll(() => { time.mockRestore(); Object.assign(globalThis, before); });

beforeEach(() => {
	now = 0;
	Object.assign(encoder, { wait: false, swallow: () => false, full: [], open: [] });
	Object.assign(source, { width: 1280, height: 720, frames: 0 });
});

const open: Sender[] = [];
/** `takes`: the line takes every piece at once. */
async function sender(kind: PictureKind, { takes = true, full = true, tracks = [] as { kind: string; readyState: string; stop(): void }[], stream = { getTracks: () => tracks } as unknown } = {}) {
	const sent: WabidbMediaEnvelope[] = [], said: Partial<WabidbMediaEnvelope>[] = [];
	const line = { takes };
	const host: PictureSenderHost = {
		sessionId: 'room', userId: '2', canSend: () => true, pieceSize: () => 1000, lineIsFull: () => full,
		goOn: () => { if (line.takes) sent.push(...one.waiting.splice(0)); },
		say: (words) => said.push(words), fail: (error) => { throw error; }, count() {}
	};
	const [step] = STEPS[kind], one = new PictureSender(kind, host, { step, kilobits: step.most });
	open.push(one);
	await one.start(stream as MediaStream);
	return {
		one, sent, said, line,
		/** So many ms go by; `moves`: there is something new to see all the time. */
		pass(ms: number, moves = true) { for (const end = now + ms; now < end;) { now += 40; if (moves) source.frames++; tick(); } }
	};
}
afterAll(() => { for (const one of open) one.stop(); });

test('only what goes out is numbered, so a picture the encoder swallowed leaves no hole', async () => {
	encoder.swallow = (n) => n % 3 === 1;
	const { sent, pass } = await sender('camera');
	pass(1000);
	expect(encoder.full.length).toBeGreaterThan(sent.length);
	expect(sent.map(({ seq }) => seq)).toEqual(sent.map((_, i) => i));
	expect(sent.length).toBeGreaterThan(10);
});

test('a computer that cannot keep up makes fewer pictures, not a longer and longer row of them', async () => {
	encoder.wait = true;
	const { one, sent, pass } = await sender('camera');
	pass(1000);
	expect(encoder.open.length).toBe(2);
	expect(one.held).toBeGreaterThan(10);
	for (const out of encoder.open.splice(0)) out();
	expect(sent.map(({ seq }) => seq)).toEqual([0, 1]);
});

test('while a picture waits for the line no other is made, and after one was dropped comes a full one', async () => {
	const { one, sent, line, pass } = await sender('camera', { takes: false });
	pass(1000);
	expect(encoder.full).toEqual([true]);
	expect(one.held).toBeGreaterThan(10);
	one.drop();
	line.takes = true;
	pass(400);
	const full = sent.findIndex(({ keyFrame }) => keyFrame);
	expect(full).toBe(0); // nothing that builds on the dropped one
	expect(sent.length).toBeGreaterThan(3);
});

test('whoever has nothing to build on gets a full picture, but not more than one a second', async () => {
	const { one, pass } = await sender('camera');
	pass(1200);
	encoder.full = [];
	for (let i = 0; i < 20; i++) { one.askedForFull(); pass(40); }
	expect(encoder.full.filter(Boolean)).toHaveLength(1);
	expect(encoder.full.indexOf(true)).toBeLessThan(3);
});

test('a screen that stands still gets sharp and then sends nothing until somebody asks', async () => {
	const { one, sent, pass } = await sender('screen');
	source.frames = 1;
	pass(4000, false);
	const count = sent.length;
	expect(count).toBeGreaterThan(10);
	pass(10_000, false);
	expect(sent).toHaveLength(count);
	one.askedForFull();
	pass(200, false);
	expect([sent[count].keyFrame, sent[count].again]).toEqual([true, true]);
});

test('behind another tab nobody may count what is new on a screen: it is looked at every second, and that is no reason for full pictures', async () => {
	(globalThis as any).document.hidden = true;
	const { one, sent, pass } = await sender('screen');
	source.frames = 1;
	pass(4000, false);
	encoder.full = [];
	pass(60_000, false);
	expect(encoder.full.filter(Boolean).length).toBeWithin(1, 4);
	expect(encoder.full.length).toBeGreaterThan(50);
	expect(sent.at(-1)!.again).toBeUndefined(); // there may be something new in it
	sent.length = 0;
	one.askedForFull();
	pass(1100, false);
	(globalThis as any).document.hidden = false;
	// A full one is blurry at first. Whoever has a sharp picture keeps it until this one is sharp, too.
	expect(sent.length).toBeGreaterThan(5);
	expect(sent.filter(({ again }) => !again)).toEqual([]);
});

test('behind another tab a film that comes slowly does not stand still after a full picture', async () => {
	(globalThis as any).document.hidden = true;
	const { one, sent, pass } = await sender('screen');
	source.frames = 1;
	pass(4000, false);
	one.use({ step: STEPS.screen.at(-1)!, kilobits: 60 });
	pass(20_000, false);
	sent.length = 0;
	one.askedForFull();
	pass(20_000, false);
	(globalThis as any).document.hidden = false;
	expect(sent[0]).toMatchObject({ keyFrame: true, again: true });
	expect(sent.length).toBeGreaterThan(8);
	// Whoever has the picture before it does not look at those that only make it sharp.
	expect(sent.filter(({ again }) => again).length).toBeLessThan(4);
});

test('a picture that has no room is taken away with a word, and comes back whole', async () => {
	const { one, sent, said, pass } = await sender('camera');
	pass(500);
	one.use(null);
	const count = sent.length;
	pass(2000);
	expect(sent).toHaveLength(count);
	expect(said).toEqual([{ source: 'camera', why: 'line' }]);
	one.use({ step: STEPS.camera[3], kilobits: 40 });
	pass(400);
	expect([sent[count].keyFrame, sent[count].seq]).toEqual([true, count]);
});

test('a camera was let go because another one is about to come, and the line gets weaker meanwhile: the last picture stays, and nobody sees black', async () => {
	const camera = { kind: 'video', readyState: 'live', stop() {} }, { one, pass } = await sender('camera', { tracks: [camera] });
	pass(1000);
	camera.readyState = 'ended';
	one.use({ step: STEPS.camera.at(-1)!, kilobits: 40 });
	const from = drawn.length;
	pass(5000);
	expect(drawn.length - from).toBeGreaterThan(3);
	expect([...new Set(drawn.slice(from))]).toEqual(['the picture']);
});

test('a phone held upright keeps its shape, and a small picture is not blown up', () => {
	const [step] = STEPS.camera;
	const upright = sizeFor(step, 1080, 1920);
	expect(upright.height / upright.width).toBeCloseTo(16 / 9, 1);
	expect(upright.width * upright.height).toBeLessThanOrEqual(step.width * step.height * 1.02);
	expect(sizeFor(step, 320, 240)).toEqual({ width: 320, height: 240 });
});

test('the hidden video that reads a screen gets its pictures in the Linux app too, and nobody hears the sound of that screen', () => inBrowser('the Linux app', async () => {
	const video = new LinuxAppVideo(), create = document.createElement;
	document.createElement = ((name: string) => (name === 'video' ? video : create.call(document, name))) as typeof create;
	try { await sender('screen', { stream: new MadeUpStream('screen', 'microphone') }); } finally { document.createElement = create; }
	await aMoment();
	expect([video.players.map(({ awake }) => awake), video.heard]).toEqual([[true], false]);
}));
