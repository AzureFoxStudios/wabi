import { afterEach, describe, expect, spyOn, test, beforeAll, afterAll, beforeEach } from 'bun:test';
import { get } from 'svelte/store';
import { STEPS } from './pictureBrake';
import {
	WabidbVideoLane,
	splitFrameIntoChunks,
	wabidbRemoteVideoStreams,
	wabidbRemoteVideoSessions,
	wabidbLocalPreviewStreams,
	setWabidbRemoteVideoStream
} from './wabidbVideoLane';
import { wabidbPictureTrouble } from './pictureTrouble';

/**
 * Round 5 regression suite: the receiver must expose remote video through the
 * decode canvas's captureStream — NEVER a bare MediaStreamTrackGenerator. The
 * generator track was never fed (no writable wiring), so every remote video
 * tile rendered black on Chromium while diagnostics counted rx/dec > 0
 * (2026-08-26 "picked a window, nothing rendered" / 2026-08-27 "call renders,
 * screenshare doesn't").
 */

class FakeVideoFrame {
	codedWidth: number;
	codedHeight: number;
	closed = false;
	constructor(codedWidth: number, codedHeight: number) {
		this.codedWidth = codedWidth;
		this.codedHeight = codedHeight;
	}
	close(): void {
		this.closed = true;
	}
}

class FakeEncodedVideoChunk {
	type: 'key' | 'delta';
	timestamp: number;
	data: Uint8Array;
	constructor(init: { type: 'key' | 'delta'; timestamp: number; data: Uint8Array }) {
		this.type = init.type;
		this.timestamp = init.timestamp;
		this.data = init.data;
	}
}

class FakeVideoDecoder {
	static instances: FakeVideoDecoder[] = [];
	output: (frame: FakeVideoFrame) => void;
	configuredWidth = 640;
	configuredHeight = 360;
	decodeCount = 0;
	constructor(init: { output: (frame: FakeVideoFrame) => void; error: (e: unknown) => void }) {
		this.output = init.output;
		FakeVideoDecoder.instances.push(this);
	}
	configure(config: { width?: number; height?: number }): void {
		this.configuredWidth = config.width ?? this.configuredWidth;
		this.configuredHeight = config.height ?? this.configuredHeight;
	}
	decode(_chunk: FakeEncodedVideoChunk): void {
		this.decodeCount++;
		// Emit synchronously with the configured dimensions — the lane sizes
		// its canvas from the first decoded frame.
		this.output(new FakeVideoFrame(this.configuredWidth, this.configuredHeight));
	}
	close(): void {}
}

class FakeVideoEncoder {
	static instances: FakeVideoEncoder[] = [];
	output: (chunk: any) => void;
	constructor(init: { output: (chunk: any) => void }) { this.output = init.output; FakeVideoEncoder.instances.push(this); }
	static async isConfigSupported(): Promise<{ supported: boolean }> {
		return { supported: true };
	}
	configure(): void {}
	encode(): void {}
	close(): void {}
}

interface FakeCanvas {
	width: number;
	height: number;
	drawCount: number;
	capturedFps: number | null;
	lastStream: { __fromCanvas: boolean; getTracks: () => unknown[] } | null;
	getContext(kind: string): { drawImage: (...args: unknown[]) => void } | null;
	captureStream(fps?: number): { __fromCanvas: boolean; getTracks: () => unknown[] };
}

function fakeCanvas(): FakeCanvas {
	const canvas: FakeCanvas = {
		width: 0,
		height: 0,
		drawCount: 0,
		capturedFps: null,
		lastStream: null,
		getContext(kind) {
			if (kind !== '2d') return null;
			return { drawImage: () => { canvas.drawCount++; } };
		},
		captureStream(fps?: number) {
			canvas.capturedFps = fps ?? null;
			const stream = {
				__fromCanvas: true,
				getTracks: () => [{ kind: 'video', stop: () => {} }]
			};
			canvas.lastStream = stream;
			return stream;
		}
	};
	return canvas;
}

const createdCanvases: FakeCanvas[] = [];

const savedGlobals: Record<string, unknown> = {};

beforeAll(() => {
	for (const key of [
		'VideoEncoder',
		'VideoDecoder',
		'VideoFrame',
		'EncodedVideoChunk',
		'MediaStreamTrackGenerator',
		'MediaStreamTrackProcessor',
		'document'
	]) {
		savedGlobals[key] = (globalThis as Record<string, unknown>)[key];
	}
	(globalThis as any).VideoEncoder = FakeVideoEncoder;
	(globalThis as any).VideoDecoder = FakeVideoDecoder;
	(globalThis as any).VideoFrame = FakeVideoFrame;
	(globalThis as any).EncodedVideoChunk = FakeEncodedVideoChunk;
	// If ANY code path reintroduces the generator fast path, constructing it
	// throws here — the black-tile bug must fail loudly, not silently.
	(globalThis as any).MediaStreamTrackGenerator = class {
		constructor() {
			throw new Error('MediaStreamTrackGenerator must not be used — its writable is never fed');
		}
	};
	(globalThis as any).MediaStreamTrackProcessor = class {};
	(globalThis as any).document = {
		createElement: (tag: string) => {
			if (tag === 'video') return { srcObject: null, play: async () => {} };
			if (tag !== 'canvas') throw new Error(`unexpected createElement(${tag})`);
			const canvas = fakeCanvas();
			createdCanvases.push(canvas);
			return canvas;
		}
	};
});

afterAll(() => {
	for (const [key, value] of Object.entries(savedGlobals)) {
		(globalThis as Record<string, unknown>)[key] = value;
	}
	FakeVideoDecoder.instances.length = 0;
});

function flush(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
	wabidbRemoteVideoStreams.set(new Map());
});

function makeLane(extra?: { jitterBufferTargetMs?: number; gapRecoveryTimeoutMs?: number }): WabidbVideoLane {
	return new WabidbVideoLane({
		sessionId: 'channel:c1',
		userId: '2',
		socket: { id: 'sock-self', emit: () => {} },
		// Immediate-decode mode: these tests assert synchronous decode on
		// arrival. The buffered path (default 150ms playout delay) is
		// covered by the jitter-buffer suite below.
		jitterBufferTargetMs: 0,
		...extra
	});
}

function screenEnvelopeFrom(userId: string, seq: number, bytes: Uint8Array) {
	return splitFrameIntoChunks('channel:c1', userId, seq, bytes, {
		codec: 'vp8',
		width: 1280,
		height: 720,
		keyFrame: true,
		source: 'screen'
	});
}

describe('wabidb video lane receiver display path', () => {
	test('session lanes isolate same-user decoding and preserve another session on revocation', async () => {
		const first = makeLane();
		const second = new WabidbVideoLane({ sessionId: 'channel:other', userId: '2', socket: { id: 'self', emit() {} }, jitterBufferTargetMs: 0 });
		const envelope = { ...screenEnvelopeFrom('3', 0, new Uint8Array([1]))[0], senderSocket: 'peer' };
		first.handleRemoteEnvelope(envelope);
		const firstStream = get(wabidbRemoteVideoStreams).get('user-3:screen');
		second.handleRemoteEnvelope({ ...envelope, sessionId: 'channel:other' });
		const secondStream = get(wabidbRemoteVideoStreams).get('user-3:screen');
		expect(firstStream).not.toBe(secondStream);
		expect(get(wabidbRemoteVideoSessions).get('channel:c1')?.get('user-3:screen')).toBe(firstStream);
		first.stopAll();
		expect(get(wabidbRemoteVideoStreams).get('user-3:screen')).toBe(secondStream);
		expect(get(wabidbRemoteVideoSessions).has('channel:c1')).toBe(false);
		const decoded = second.diag.receiver.framesDecoded;
		second.handleRemoteEnvelope(envelope); // wrong session cannot contaminate a decoder
		expect(second.diag.receiver.framesDecoded).toBe(decoded);
		second.stopAll();
	});

	test('late decoder output is closed, not published after removal or replacement', async () => {
		const lane = makeLane();
		const env = { ...screenEnvelopeFrom('3', 0, new Uint8Array([1]))[0], senderSocket: 'peer' };
		lane.handleRemoteEnvelope(env);
		const old = FakeVideoDecoder.instances.at(-1)!;
		lane.stopRemoteUser('3');
		lane.handleRemoteEnvelope(env);
		const current = get(wabidbRemoteVideoStreams).get('user-3:screen');
		const late = new FakeVideoFrame(16, 16); old.output(late);
		expect(late.closed).toBe(true);
		expect(get(wabidbRemoteVideoStreams).get('user-3:screen')).toBe(current);
		const newer = FakeVideoDecoder.instances.at(-1)!;
		lane.stopAll();
		const afterStop = new FakeVideoFrame(16, 16); newer.output(afterStop);
		expect(afterStop.closed).toBe(true);
		expect(get(wabidbRemoteVideoStreams).has('user-3:screen')).toBe(false);
	});

	test('stop during codec selection disposes pending capture and cannot resurrect a sender', async () => {
		const original = FakeVideoEncoder.isConfigSupported;
		let finish!: (value: { supported: boolean }) => void;
		FakeVideoEncoder.isConfigSupported = () => new Promise(resolve => { finish = resolve; });
		const lane = makeLane(); let stopped = 0;
		const stream = { getTracks: () => [{ stop() { stopped++; } }] } as any;
		try {
			const pending = lane.startLocalVideo('camera', stream).catch(error => error);
			lane.stopAll(); expect(stopped).toBe(1);
			finish({ supported: true });
			expect((await pending).name).toBe('AbortError');
			expect(lane.isActive).toBe(false);
			expect(get(wabidbLocalPreviewStreams).has('camera')).toBe(false);
		} finally { FakeVideoEncoder.isConfigSupported = original; lane.stopAll(); }
	});

	test('encoded output obeys the room gate and cannot emit after stop', async () => {
		let allowed = true, pieces = 0;
		const lane = new WabidbVideoLane({ sessionId: 'channel:gate', userId: '2', canSend: () => allowed,
			socket: { emit: (_event: string, { payload }: any) => { if (payload) pieces++; } } });
		const stream = { getTracks: () => [{ stop() {} }] } as any;
		await lane.startLocalVideo('camera', stream);
		const encoder = FakeVideoEncoder.instances.at(-1)!;
		const chunk = { byteLength: 1, type: 'key', copyTo(bytes: Uint8Array) { bytes[0] = 1; } };
		encoder.output(chunk); expect(pieces).toBe(1);
		allowed = false; encoder.output(chunk); expect(pieces).toBe(1);
		allowed = true; lane.stopAll(); encoder.output(chunk); expect(pieces).toBe(1);
	});
	test('remote screen frames expose a canvas-captured stream (never an unfed generator)', async () => {
		const lane = makeLane();
		const envelopes = screenEnvelopeFrom('3', 0, new Uint8Array([1, 2, 3, 4]));
		lane.handleRemoteEnvelope({ ...envelopes[0], senderSocket: 'sock-other' });
		await flush();

		const streams = get(wabidbRemoteVideoStreams);
		expect(streams.has('user-3:screen')).toBe(true);
		const stream = streams.get('user-3:screen') as any;
		// The stream must come from canvas.captureStream — the only path that
		// actually carries the decoded frames.
		expect(stream?.__fromCanvas).toBe(true);
		expect(stream.getTracks().length).toBeGreaterThan(0);

		// The decode canvas received the frame. A shared screen and a camera may both have 24 a second, and none may be passed over.
		const canvas = createdCanvases.at(-1)!;
		expect(canvas.drawCount).toBeGreaterThan(0);
		expect(canvas.capturedFps).toBeGreaterThan(24);

		lane.stopAll();
		setWabidbRemoteVideoStream('user-3:screen', null);
	});

	test('self envelopes (same socket) are dropped before decoding', async () => {
		FakeVideoDecoder.instances.length = 0;
		const lane = makeLane();
		const envelopes = screenEnvelopeFrom('3', 1, new Uint8Array([5, 6]));
		lane.handleRemoteEnvelope({ ...envelopes[0], senderSocket: 'sock-self' });
		await flush();
		expect(get(wabidbRemoteVideoStreams).has('user-3:screen')).toBe(false);
		expect(FakeVideoDecoder.instances.length).toBe(0);
	});

	test('switching a camera or screen off takes the picture away at the other end, and only that one', async () => {
		const sent: any[] = [];
		const sender = new WabidbVideoLane({ sessionId: 'channel:c1', userId: '6', socket: { emit: (_event: string, data: any) => sent.push(data) } });
		await sender.startLocalVideo('screen', { getTracks: () => [{ stop() {} }] } as any);
		sender.stopLocalVideoSource('screen');
		expect(sent).toEqual([{ sessionId: 'channel:c1', userId: '6', kind: 'video', source: 'screen', seq: 0, payload: '', ended: true, at: expect.any(Number) }]);
		// A second one that replaces the first is no end: the picture just goes on.
		await sender.startLocalVideo('screen', { getTracks: () => [{ stop() {} }] } as any);
		await sender.startLocalVideo('screen', { getTracks: () => [{ stop() {} }] } as any);
		expect(sent).toHaveLength(1);

		const lane = makeLane();
		for (const user of ['6', '7']) lane.handleRemoteEnvelope({ ...screenEnvelopeFrom(user, 0, new Uint8Array([1, 2]))[0], senderSocket: 'sock-other' });
		await flush();
		lane.handleRemoteEnvelope({ ...sent[0], source: 'camera', senderSocket: 'sock-other' });
		expect(get(wabidbRemoteVideoStreams).has('user-6:screen')).toBe(true);
		lane.handleRemoteEnvelope({ ...sent[0], senderSocket: 'sock-other' });
		expect(get(wabidbRemoteVideoStreams).has('user-6:screen')).toBe(false);
		expect(get(wabidbRemoteVideoStreams).has('user-7:screen')).toBe(true);
		sender.stopAll(); lane.stopAll();
	});

	test('a connection of somebody who is still there with another one takes only its own pictures along', () => {
		const lane = makeLane(), shown = () => [...get(wabidbRemoteVideoSessions).get('channel:c1')?.keys() ?? []].sort();
		const over = (senderSocket: string, source: 'camera' | 'screen', seq = 0) => lane.handleRemoteEnvelope({ ...screenEnvelopeFrom('6', seq, new Uint8Array([1, 2]))[0], source, senderSocket });
		over('old', 'camera'); over('old', 'screen');
		over('new', 'camera', 1); // the camera came back after their network changed, the screen did not
		lane.stopRemoteUser('user-6', 'old');
		expect(shown()).toEqual(['user-6:camera']);
		// Of a picture that their line had no room for only a word has come.
		const word = () => get(wabidbPictureTrouble).get('channel:c1')?.get('user-6:screen');
		lane.handleRemoteEnvelope({ sessionId: 'channel:c1', userId: '6', kind: 'video', source: 'screen', seq: 0, payload: '', ended: true, why: 'line', senderSocket: 'old' });
		expect(word()).toBe('off');
		lane.stopRemoteUser('user-6', 'old');
		expect([word(), shown()]).toEqual([undefined, ['user-6:camera']]);
		lane.stopRemoteUser('user-6');
		expect(shown()).toEqual([]);
		lane.stopAll();
	});

	test('a picture that a weak line took away keeps its place with a word, until it is switched off', async () => {
		const lane = makeLane(), key = 'user-6:screen';
		const say = (words: object) => lane.handleRemoteEnvelope({ sessionId: 'channel:c1', userId: '6', kind: 'video', source: 'screen', seq: 0, payload: '', ended: true, ...words, senderSocket: 'sock-other' });
		const word = () => get(wabidbPictureTrouble).get('channel:c1')?.get(key);
		lane.handleRemoteEnvelope({ ...screenEnvelopeFrom('6', 0, new Uint8Array([1, 2]))[0], weak: 'small', senderSocket: 'sock-other' });
		const stream = get(wabidbRemoteVideoStreams).get(key);
		expect([Boolean(stream), word()]).toEqual([true, 'small']);
		say({ goesOn: true }); // a word for older apps only
		expect(get(wabidbRemoteVideoStreams).get(key)).toBe(stream);
		say({ why: 'line' });
		expect([get(wabidbRemoteVideoStreams).get(key), word()]).toEqual([stream, 'off']);
		say({});
		expect([get(wabidbRemoteVideoStreams).has(key), word()]).toEqual([false, undefined]);
		lane.stopAll();
	});

	test('the sound of the own screen goes on while there is room for it and a picture, and nobody else loses it for one weak line', async () => {
		const lane = (shared: boolean) => {
			const told: boolean[] = [];
			const one = new WabidbVideoLane({ sessionId: 'channel:c1', userId: '2', shared: () => shared, socket: { id: 'sock-self', emit() {} }, onScreenSound: (paused) => told.push(paused) });
			return { one, told, look(own: number, theirs: number | null) { Object.assign((one as any).room, { value: own }); (one as any).limit = theirs; (one as any).lookAtSound(); return told.at(-1); } };
		};
		const two = lane(false), room = lane(true), sound = 'x'.repeat(620);
		expect(two.look(10_000, null)).toBeUndefined(); // there is none yet
		for (const { one } of [two, room]) one.soundWent(sound);
		expect([two.look(60_000, null), two.look(10_000, null), two.look(60_000, null), two.look(60_000, 10_000)]).toEqual([undefined, true, false, true]);
		expect([room.look(60_000, 10_000), room.look(10_000, null)]).toEqual([undefined, true]);
		for (const { one } of [two, room]) one.stopAll();
	});

	test('stopAll tears the exposed stream back out of the store', async () => {
		const lane = makeLane();
		const envelopes = screenEnvelopeFrom('4', 0, new Uint8Array([7, 8, 9]));
		lane.handleRemoteEnvelope({ ...envelopes[0], senderSocket: 'sock-other' });
		await flush();
		expect(get(wabidbRemoteVideoStreams).has('user-4:screen')).toBe(true);
		lane.stopAll();
		expect(get(wabidbRemoteVideoStreams).has('user-4:screen')).toBe(false);
	});
});

/** A call, seen from the one connection of user 2, whose server leaves pictures out for whoever asks. Its clock is this one. */
describe('a weak line in a call', () => {
	let clock = 0;
	const lanes: WabidbVideoLane[] = [];
	const time = () => spyOn(performance, 'now').mockImplementation(() => clock);
	afterEach(() => { for (const lane of lanes.splice(0)) lane.stopAll(); (performance.now as any).mockRestore?.(); });

	test('voices go out thin for whoever asked, and this end asks for thin ones when its own line is weak', async () => {
		const told: any[] = [], sent: any[] = [], voices = { thin: false, stuck: false, look() {}, tryAgain() {} };
		let silent = 0, voice = 'full', held = false; // it is said again and again, only a change counts
		const laneFor = (shared: boolean) => {
			const lane = new WabidbVideoLane({ sessionId: 'channel:c1', userId: '2', shared: () => shared, voices: voices as any,
				socket: { id: 'sock-self', emit: (_event: string, { voice }: any) => { if (voice) sent.push(voice); } },
				onVoice: (shape, inAPause) => { if (shape !== voice) told.push(inAPause ? `${shape} in a pause` : shape); voice = shape; },
				onVoiceStuck: (stuck) => { if (stuck !== held) told.push({ stuck }); held = stuck; } });
			Object.assign((lane as any).line, { silent: () => silent, heard: () => { silent = 0; } });
			lanes.push(lane);
			return lane;
		};
		time();
		const lane = laneFor(false);
		const look = (seconds: number) => { clock = 10_000 + seconds * 1000; told.length = sent.length = 0; (lane as any).lookAtVoices(clock); return { told: [...told], sent: [...sent] }; };
		const say = (voice: string) => lane.handleRemoteEnvelope({ sessionId: 'channel:c1', userId: '3', kind: 'video', seq: 0, payload: '', ended: true, voice, senderSocket: 'peer' });
		expect(look(0)).toEqual({ told: [], sent: [] });
		say('thin');
		expect(look(1).told).toEqual(['thin in a pause']); // it is somebody else's line
		expect(look(7).told).toEqual([]);
		expect(look(9).told).toEqual(['full']); // nothing was said for eight seconds: they may be gone
		say('thin'); look(1); say('full');
		expect(look(2).told).toEqual(['full']);
		const patient = () => !(lane as any).line.wordsFirst;
		expect(patient()).toBe(true); // a line that is late now and then still carries pictures

		voices.thin = true;
		expect(look(10)).toEqual({ told: ['thin'], sent: ['thin'] });
		expect(patient()).toBe(false);
		expect(look(11).sent).toEqual([]);
		expect(look(12).sent).toEqual(['thin']);
		voices.stuck = true;
		silent = 2_000;
		expect(look(15)).toEqual({ told: [{ stuck: true }], sent: [] });
		const trouble = () => get(wabidbPictureTrouble).get('channel:c1')?.get('own:voice');
		expect(trouble()).toBeUndefined();
		silent = 4_000;
		look(17);
		expect(trouble()).toBe('gone');
		Object.assign(voices, { thin: false, stuck: false });
		expect(look(18)).toEqual({ told: ['full', { stuck: false }], sent: ['full'] });
		expect(patient()).toBe(true);
		expect(look(20)).toEqual({ told: [], sent: [] });
		for (const anything of [() => lane.voiceCame({ payload: '', userId: '3', source: undefined }), () => say('full')]) {
			silent = 4_000;
			look(21);
			expect(trouble()).toBe('gone');
			anything(); // whatever comes in: the line is alive
			look(22);
			expect(trouble()).toBeUndefined();
		}
		silent = 4_000;
		look(23);
		lane.stopAll();
		expect(trouble()).toBeUndefined();
	});

	/** `answers`: whether the server knows how to leave pictures out. Otherwise `waited` is what happens after a while. */
	function inTheRoom({ answers = true, shared = true, begun = true, listens = false } = {}) {
		clock = 10_000;
		time();
		const said: any[] = [], asked: string[] = [], voices = { thin: false, stuck: false, look() {}, tryAgain() {} };
		let waited = () => {};
		const lane = new WabidbVideoLane({ sessionId: 'channel:c1', userId: '2', shared: () => shared, listens: () => listens, voices: voices as any, jitterBufferTargetMs: 0, socket: {
			id: 'sock-self',
			emit: (_event: string, words: any) => said.push(words),
			timeout: () => ({ emit: (_event: string, { leaveOut }: any, answer: any) => {
				asked.push(leaveOut.join());
				if (answers) answer(null, { ok: true, leaveOut }); else waited = () => answer(new Error('operation has timed out'));
			} })
		} });
		lanes.push(lane);
		if (begun) lane.begin();
		return {
			lane, voices, said, asked, waited: () => waited(),
			comes(user: string, source: 'camera' | 'screen', at = clock) {
				const [piece] = splitFrameIntoChunks('channel:c1', user, 0, new Uint8Array([1, 2]), { codec: 'vp8', width: 640, height: 360, keyFrame: true, source });
				lane.handleRemoteEnvelope({ ...piece, at, senderSocket: `sock-${user}` });
			},
			hears: (user: string, words: object) => lane.handleRemoteEnvelope({ sessionId: 'channel:c1', userId: user, kind: 'video', seq: 0, payload: '', ended: true, ...words, senderSocket: `sock-${user}` }),
			during(seconds: number) { for (const end = clock + seconds * 1000; clock < end; clock += 200) (lane as any).goOn(); },
			word: (key: string) => get(wabidbPictureTrouble).get('channel:c1')?.get(key),
			step: (source: 'camera' | 'screen') => (lane as any).senders.get(source).step
		};
	}

	test('with room for thin voices only, the pictures are left out for that person alone, until they ask for them', () => {
		const { lane, voices, said, asked, comes, during, word } = inTheRoom();
		comes('3', 'camera'); comes('4', 'camera'); comes('4', 'screen');
		during(1);
		expect([asked.at(-1), word('own:pictures'), word('user-3:camera')]).toEqual(['', undefined, undefined]);
		voices.thin = true;
		during(2);
		expect(asked.at(-1)).toBe('camera,screen,screen-sound');
		expect(['own:pictures', 'user-3:camera', 'user-4:screen'].map(word)).toEqual(['off', 'still', 'still']);
		for (let i = 0; i < 6; i++) { comes('3', 'camera'); during(1); } // these were still under way; an old face says nothing any more, an old text still does
		expect(['own:pictures', 'user-3:camera', 'user-4:screen'].map(word)).toEqual(['off', 'off', 'still']);
		expect(said.some(({ room }) => room === 0)).toBe(false);

		said.length = 0;
		lane.showAgain();
		expect([asked.at(-1), said.some(({ ask }) => ask === 'full'), word('own:pictures')]).toEqual(['screen-sound', true, undefined]);
		expect(['user-3:camera', 'user-4:screen'].map(word)).toEqual(['off', 'still']); // the old text still stands there
		comes('3', 'camera'); comes('4', 'screen');
		expect(['user-3:camera', 'user-4:screen'].map(word)).toEqual([undefined, undefined]);
	});

	test('whoever does without pictures reads it as soon as somebody has one on, and not after it was switched off', () => {
		const { voices, during, hears, word } = inTheRoom(), words = () => ['user-3:camera', 'own:pictures'].map(word);
		voices.thin = true;
		during(1);
		expect(words()).toEqual([undefined, undefined]); // nothing is on
		hears('3', { shows: ['camera'] });
		during(2);
		expect(words()).toEqual(['off', 'off']);
		hears('3', { source: 'camera' });
		hears('3', { shows: ['camera'] }); // the server swapped the two
		during(1);
		expect(words()).toEqual([undefined, undefined]);
		during(1);
		hears('3', { shows: ['camera'] });
		during(2);
		expect(words()).toEqual(['off', 'off']);
	});

	test('everybody hears which pictures there are: when one begins, when somebody new asks, and now and then', async () => {
		const { lane, said, hears, during } = inTheRoom(), shows = () => said.splice(0).filter((one) => one.shows).map((one) => one.shows.join());
		during(12);
		expect(shows()).toEqual([]);
		await lane.startLocalVideo('camera', { getTracks: () => [{ stop() {} }] } as any);
		during(1);
		expect(shows()).toEqual(['camera']);
		await lane.startLocalVideo('screen', { getTracks: () => [{ stop() {} }] } as any);
		during(1);
		expect(shows()).toEqual(['camera,screen']);
		hears('5', { ask: 'full' });
		during(1);
		expect(shows()).toEqual(['camera,screen']);
		hears('5', { ask: 'full' }); // no more often than that
		during(8);
		expect(shows()).toEqual([]);
		during(2);
		expect(shows()).toEqual(['camera,screen']);
	});

	test('a piece that the server swapped with the word that its picture ends: the old picture does not come back, and the next one stays', () => {
		const { lane, comes, hears } = inTheRoom(), there = () => get(wabidbRemoteVideoStreams).has('user-3:camera');
		comes('3', 'camera', 500);
		expect(there()).toBe(true);
		hears('3', { source: 'camera', at: 520 });
		comes('3', 'camera', 515);
		expect(there()).toBe(false);
		comes('3', 'camera', 530);
		expect(there()).toBe(true);
		// The other way round: the word is about the picture before this one.
		hears('3', { source: 'camera', at: 520 });
		expect(there()).toBe(true);
		// It was loaded again and says over its new connection that nothing is on. There the clock begins anew.
		lane.handleRemoteEnvelope({ sessionId: 'channel:c1', userId: '3', kind: 'video', seq: 0, payload: '', ended: true, source: 'camera', at: 20, senderSocket: 'another' });
		expect(there()).toBe(false);
	});

	test('in a call of two a picture that begins while there is no room for any gets its word too', async () => {
		const { lane, said, hears, during } = inTheRoom({ shared: false });
		hears('3', { room: 0 });
		await lane.startLocalVideo('screen', { getTracks: () => [{ stop() {} }] } as any);
		during(1);
		expect(said.filter((one) => one.shows ?? one.why).map((one) => one.shows ?? one.why)).toEqual([['screen']]);
	});

	test('the sound of a shared screen that is left out is worth a word, and so are the cameras', () => {
		const { lane, during, hears, word } = inTheRoom(), words = () => ['own:pictures', 'own:cameras', 'own:sound'].map(word);
		const out = (without: string[]) => { Object.defineProperty((lane as any).viewer, 'without', { configurable: true, get: () => without }); during(1); };
		hears('3', { shows: ['screen'] }); hears('4', { shows: ['camera'] });
		lane.voiceCame({ payload: '', source: 'screen', userId: '3', at: 1 }, 'sock-3');
		out([]);
		expect(words()).toEqual([undefined, undefined, undefined]);
		out(['camera']);
		expect(words()).toEqual([undefined, 'off', undefined]);
		out(['camera', 'screen-sound']);
		expect(words()).toEqual([undefined, 'off', 'off']);
		hears('3', { source: 'screen' }); hears('4', { source: 'camera' });
		out(['camera', 'screen-sound']);
		expect(words()).toEqual([undefined, undefined, undefined]); // there is nothing to miss
	});

	test('in a call of two the server helps whoever nobody hears', () => {
		for (const [listens, all] of [[true, 'camera,screen,screen-sound'], [false, '']] as const) {
			const { voices, asked, comes, during } = inTheRoom({ shared: false, listens });
			comes('3', 'camera');
			voices.thin = true;
			during(1);
			expect(asked.at(-1)).toBe(all);
		}
	});

	test('for a weak line in the room a screen gets smaller for everybody, but stays readable, and hardly smaller when the server helps', async () => {
		const { lane, hears, during, step } = inTheRoom();
		await lane.startLocalVideo('screen', { getTracks: () => [{ stop() {} }] } as any);
		during(60);
		expect(step('screen').fps).toBe(12);
		hears('5', { room: 2_000 }); // an older app
		during(1);
		expect([step('screen').fps, step('screen').width]).toEqual([4, 1280]);
		hears('5', { room: 2_000, without: ['camera'] });
		during(1);
		expect(step('screen').fps).toBe(8);
		hears('5', { room: 2_000, without: ['screen'] }); // they do not get it at all
		during(1);
		expect(step('screen').fps).toBe(12);
	});

	test('with two in the call this end says at once which pieces have come, also when two came the wrong way round', () => {
		const { said, comes, during, hears } = inTheRoom({ shared: false }), got = () => said.filter((one) => one.got).map((one) => one.got);
		comes('3', 'camera', 500);
		expect(got()).toEqual([500]);
		clock += 20;
		comes('3', 'camera', 540); comes('3', 'camera', 520);
		during(1);
		expect(got()).toEqual([500, 540]);
		hears('3', { ask: 'full' }); // their page was loaded again, and its clock begins anew
		clock += 200;
		comes('3', 'camera', 40);
		expect(got()).toEqual([500, 540, 40]);

		const room = inTheRoom();
		room.comes('3', 'camera');
		room.during(1);
		expect(room.said.some((one) => one.got)).toBe(false);
	});

	test('a piece that comes behind the word that its picture ends has come all the same: the other end does not wait for it', () => {
		const { said, comes, hears, during } = inTheRoom({ shared: false });
		comes('3', 'camera', 500);
		hears('3', { source: 'camera', at: 540 });
		comes('3', 'camera', 530);
		during(1);
		expect(said.filter((one) => one.got).map((one) => one.got)).toEqual([500, 530]);
	});

	test('with two in the call no piece goes out while word of the last ones is overdue, and what waited too long is not sent', async () => {
		const { lane, said, hears, during } = inTheRoom({ shared: false }), sent = () => said.filter((one) => one.payload);
		await lane.startLocalVideo('camera', { getTracks: () => [{ stop() {} }] } as any);
		const encoder = FakeVideoEncoder.instances.at(-1)!;
		const picture = (type = 'key') => encoder.output({ byteLength: 1, type, copyTo(bytes: Uint8Array) { bytes[0] = 1; } });
		picture(); during(3); picture();
		expect(sent()).toHaveLength(2); // an app that says nothing about it holds nothing up

		lane.voiceCame({ payload: '', userId: '3', source: undefined, at: 1 }, 'sock-3');
		picture(); clock += 100; hears('3', { got: sent().at(-1).at });
		picture(); during(0.4); picture();
		expect(sent()).toHaveLength(5);
		during(0.4); picture();
		expect(sent()).toHaveLength(5);
		hears('3', { got: sent().at(-1).at }); during(0.2);
		expect(sent()).toHaveLength(6);

		during(0.8); picture(); during(1.6);
		hears('3', { got: sent().at(-1).at }); during(0.4);
		expect(sent()).toHaveLength(6);
		picture('delta');
		expect(sent()).toHaveLength(6); // it builds on one that nobody has
		picture();
		expect(sent()).toHaveLength(7);
	});

	test('whoever comes into a room with a line that is known to be weak asks for none of the pictures, before anybody knows whether the server can', () => {
		const { voices, asked, lane } = inTheRoom({ begun: false });
		voices.thin = true;
		lane.begin();
		expect(asked[0]).toBe('camera,screen,screen-sound');
	});

	test('the weak line of somebody else makes a picture small, but only the own line takes it away', async () => {
		const { lane, hears, during, step } = inTheRoom({ shared: false });
		await lane.startLocalVideo('camera', { getTracks: () => [{ stop() {} }] } as any);
		during(10);
		hears('3', { room: 300 });
		during(1);
		expect(step('camera')).toBe(STEPS.camera[STEPS.camera.length - 1]);
	});

	test('after a stop the pictures begin slowly again, because nobody knows what the line takes now', async () => {
		const { lane, said, hears, during } = inTheRoom({ shared: false });
		await lane.startLocalVideo('screen', { getTracks: () => [{ stop() {} }] } as any);
		const encoder = FakeVideoEncoder.instances.at(-1)!;
		/** How much of a large picture goes out in a second. */
		const second = () => {
			said.length = 0;
			encoder.output({ byteLength: 150_000, type: 'key', copyTo() {} });
			during(1);
			return said.reduce((sum, { payload }) => sum + (payload?.length ?? 0), 0);
		};
		during(10);
		const quick = second();
		hears('3', { room: 0 });
		during(2);
		hears('3', { room: 260_000 });
		expect(second()).toBeWithin(1, quick / 3);
	});

	test('an older server leaves nothing out, and in the end nothing is wanted of it', () => {
		const { lane, voices, asked, comes, during, word, waited } = inTheRoom({ answers: false }), all = 'camera,screen,screen-sound';
		spyOn((lane as any).line, 'hasRead').mockReturnValue(true);
		comes('3', 'camera');
		voices.thin = true;
		during(1);
		waited(); waited(); waited();
		during(2);
		expect([asked, word('own:pictures')]).toEqual([['', all, all, ''], undefined]);
	});
});

/**
 * Jitter-buffer + loss-recovery suite (receiver). The relay has no
 * NACK/FEC, so the receiver must (a) absorb arrival jitter with a small
 * playout delay and (b) recover from a lost frame by dropping to the next
 * keyframe. These tests run the BUFFERED path (jitterBufferTargetMs > 0).
 */

function envWith(userId: string, seq: number, keyFrame: boolean): any {
	const e = splitFrameIntoChunks('channel:c1', userId, seq, new Uint8Array([1, 2, 3]), {
		codec: 'vp8', width: 640, height: 360, keyFrame, source: 'screen'
	})[0];
	return { ...e, senderSocket: 'peer' };
}

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

describe('wabidb video lane jitter buffer + loss recovery', () => {
	test('a keyframe is held until the playout target, then decoded', async () => {
		const lane = makeLane({ jitterBufferTargetMs: 100 });
		const before = FakeVideoDecoder.instances.length;
		lane.handleRemoteEnvelope(envWith('3', 0, true));
		// Not decoded immediately — the playout delay holds it.
		expect(FakeVideoDecoder.instances.length).toBe(before);
		expect(lane.diag.receiver.framesDecoded).toBe(0);
		await sleep(160);
		expect(lane.diag.receiver.framesDecoded).toBe(1);
		expect(FakeVideoDecoder.instances.length).toBe(before + 1);
		lane.stopAll();
	});

	test('a delta after a gap is held; the next keyframe recodes and resumes', async () => {
		const lane = makeLane({ jitterBufferTargetMs: 100 });
		const before = FakeVideoDecoder.instances.length;
		lane.handleRemoteEnvelope(envWith('3', 0, true)); // seq 0 keyframe
		await sleep(160);
		expect(lane.diag.receiver.framesDecoded).toBe(1);
		// seq 2 arrives but seq 1 was lost — the delta is undecodable and
		// must NOT be decoded (feeding it would corrupt the decoder).
		lane.handleRemoteEnvelope(envWith('3', 2, false));
		await sleep(160);
		expect(lane.diag.receiver.framesDecoded).toBe(1);
		// The next keyframe (seq 3) recovers: it is decodable regardless of
		// the gap, so playout resumes from it.
		lane.handleRemoteEnvelope(envWith('3', 3, true));
		await sleep(160);
		expect(lane.diag.receiver.framesDecoded).toBe(2);
		lane.stopAll();
	});

	test('a keyframe-waiting buffer flushes after the gap-recovery timeout', async () => {
		const lane = makeLane({ jitterBufferTargetMs: 100, gapRecoveryTimeoutMs: 120 });
		const before = FakeVideoDecoder.instances.length;
		lane.handleRemoteEnvelope(envWith('3', 0, true));
		await sleep(160);
		expect(lane.diag.receiver.framesDecoded).toBe(1);
		// A delta with a gap, and NO keyframe ever arrives. The buffer must
		// flush (hold the last good frame) rather than wait forever.
		lane.handleRemoteEnvelope(envWith('3', 5, false));
		await sleep(220);
		expect(lane.diag.receiver.framesDecoded).toBe(1);
		// The stale delta was flushed — a fresh keyframe now decodes cleanly.
		lane.handleRemoteEnvelope(envWith('3', 6, true));
		await sleep(160);
		expect(lane.diag.receiver.framesDecoded).toBe(2);
		lane.stopAll();
	});

	test('a sender restart (seq regression to 0) resets and decodes the new keyframe', async () => {
		const lane = makeLane({ jitterBufferTargetMs: 100 });
		const before = FakeVideoDecoder.instances.length;
		lane.handleRemoteEnvelope(envWith('3', 0, true));
		await sleep(160);
		expect(lane.diag.receiver.framesDecoded).toBe(1);
		// Sender restarts: a new stream begins at seq 0 with a keyframe.
		// The seq regression is the restart signal — decode immediately.
		lane.handleRemoteEnvelope(envWith('3', 0, true));
		await sleep(160);
		expect(lane.diag.receiver.framesDecoded).toBe(2);
		lane.stopAll();
	});

	test('stopAll clears the playout timer and pending buffers', async () => {
		const lane = makeLane({ jitterBufferTargetMs: 100 });
		lane.handleRemoteEnvelope(envWith('3', 0, true));
		// Buffer is non-empty (frame held for playout).
		lane.stopAll();
		// No crash, and a frame arriving after stop is ignored.
		lane.handleRemoteEnvelope(envWith('3', 1, false));
		await sleep(160);
		expect(lane.diag.receiver.framesDecoded).toBe(0);
	});
});
