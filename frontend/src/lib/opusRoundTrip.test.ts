import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fromBase64, toBase64 } from './callLock/bytes';
import { sealPiece } from './callLock/callPieces';
import { frameKey } from './callLock/sframe';
import { A_HEAD, DECODER_GOES_ON, headerFirst, numberByKind } from './oggPages';
import { VOICE_SHAPES, type VoiceShape } from './relayAudioCapture';

/** Execute the shipped worker glue AND real libopus WASM with a minimal
 * worker host. This tests codecs, not physical devices, CSP or audibility. */
async function codec(kind: 'encoder' | 'decoder', behind = kind === 'decoder' ? DECODER_GOES_ON : '') {
	const outputs: any[] = [];
	const root = new URL('../../node_modules/opus-recorder/dist/', import.meta.url);
	const scope: any = {
		console, setTimeout, clearTimeout, WebAssembly, atob, close() {},
		postMessage: (message: any) => outputs.push(message),
		wasmBytes: kind === 'decoder' ? new Uint8Array(readFileSync(new URL('decoderWorker.min.wasm', root))) : undefined
	};
	scope.self = scope;
	// Declare Module in the script, matching the production blob prelude.
	// Bun's VM var binding does not preserve an injected Module property.
	runInNewContext(`var Module={wasmBinary:wasmBytes};\n${readFileSync(new URL(`${kind}Worker.min.js`, root), 'utf8')}\n${behind}`, scope);
	await scope.Module.mainReady;
	return { scope, outputs, send: async (data: any) => {
		scope.onmessage({ data });
		for (let n = 0; n < 4; n++) await Promise.resolve();
	} };
}

test('real Opus pages -> real decoder -> actual playback processor preserve a continuous tone', async () => {
	const encoder = await codec('encoder');
	await encoder.send({ command: 'init', encoderSampleRate: 48000, originalSampleRate: 48000,
		numberOfChannels: 1, encoderFrameSize: 20, maxFramesPerPage: 2 });
	await encoder.send({ command: 'getHeaderPages' });
	const samples = 96000;
	for (let offset = 0; offset < samples; offset += 960) {
		const pcm = Float32Array.from({ length: 960 }, (_, i) => 0.4 * Math.sin(2 * Math.PI * 440 * (offset + i) / 48000));
		await encoder.send({ command: 'encode', buffers: [pcm] });
	}
	await encoder.send({ command: 'done' });
	const pages = encoder.outputs.filter(m => m.message === 'page').map(m => m.page);
	expect(pages.length).toBeGreaterThan(45); // ~40ms pages, not 800ms bursts
	const decoder = await codec('decoder');
	await decoder.send({ command: 'init', decoderSampleRate: 48000, outputBufferSampleRate: 48000, bufferLength: 960 });
	for (const page of pages) await decoder.send({ command: 'decode', pages: page });
	await decoder.send({ command: 'done' });
	const chunks = decoder.outputs.filter(Array.isArray).map(channels => new Float32Array(channels[0]));
	const decodedSamples = chunks.reduce((sum, pcm) => sum + pcm.length, 0);
	expect(decodedSamples).toBeGreaterThanOrEqual(samples - 1920);
	expect(decodedSamples).toBeLessThanOrEqual(samples + 1920);
	let Processor: any;
	runInNewContext(readFileSync(new URL('./audio-worklet-playback.js', import.meta.url), 'utf8'), {
		AudioWorkletProcessor: class { port = { onmessage: null, postMessage() {} }; },
		registerProcessor: (_name: string, p: any) => { Processor = p; }, Float32Array, sampleRate: 48000
	});
	const playback = new Processor();
	// Playback holds a short reserve before it starts, so what comes out is the decoded audio
	// delayed by that reserve: every sample, in order, none dropped or repeated.
	const heard: number[] = [];
	const render = (frames: number) => {
		const output = new Float32Array(frames);
		playback.process([], [[output]]);
		heard.push(...output);
	};
	for (const pcm of chunks) {
		playback.port.onmessage({ data: { pcm } });
		render(pcm.length);
	}
	for (let i = 0; i < 10; i++) render(960);
	const decoded = chunks.flatMap(pcm => Array.from(pcm));
	const delay = [0, 1, 2, 3, 4, 5, 6].map(pages => pages * 960)
		.find(offset => decoded.every((sample, i) => heard[offset + i] === sample));
	expect(delay).toBeDefined();
	expect(delay).toBeLessThanOrEqual(5760);
	let energy = 0;
	for (const sample of decoded) energy += sample * sample;
	const played = decoded.length;
	expect(Math.sqrt(energy / played)).toBeGreaterThan(0.2);
	expect(Math.sqrt(energy / played)).toBeLessThan(0.35);
	await encoder.send({ command: 'close' });
});

test('an encoder that gives sound before the header: sent in order it is whole, and as an older app sent it, it is heard too', async () => {
	/** A tone. So many of its pieces come before the encoder is asked for the header. */
	const speak = async (before: number, pieces: number) => {
		const encoder = await codec('encoder');
		await encoder.send({ command: 'init', encoderSampleRate: 48000, originalSampleRate: 48000, numberOfChannels: 1, encoderFrameSize: 20, maxFramesPerPage: 2, serial: 7 });
		for (let frame = 0; frame <= 2 * pieces; frame++) {
			if (frame === 2 * before) await encoder.send({ command: 'getHeaderPages' });
			await encoder.send({ command: 'encode', buffers: [Float32Array.from({ length: 960 }, (_, i) => 0.4 * Math.sin(2 * Math.PI * 440 * (frame * 960 + i) / 48000))] });
		}
		const { Module, module: { exports: { OggOpusEncoder } } } = encoder.scope, sums = new OggOpusEncoder({}, Module);
		return { pages: encoder.outputs.filter((m) => m.message === 'page').map((m) => m.page as Uint8Array),
			/** By the encoder's own count. */
			whole: (page: Uint8Array) => sums.getChecksum(page.map((byte, at) => at >= 22 && at < 26 ? 0 : byte)) === new DataView(page.buffer).getUint32(22, true) };
	};
	const heard = async (pages: Uint8Array[]) => {
		const decoder = await codec('decoder');
		await decoder.send({ command: 'init', decoderSampleRate: 48000, outputBufferSampleRate: 48000, bufferLength: 960 });
		for (const page of pages) await decoder.send({ command: 'decode', pages: page });
		const pcm = decoder.outputs.filter(Array.isArray).flatMap((channels) => [...channels[0]] as number[]);
		return { seconds: pcm.length / 48000, loud: Math.sqrt(pcm.reduce((sum, sample) => sum + sample * sample, 0) / pcm.length) };
	};
	const numbers = (pages: Uint8Array[]) => pages.map((page) => new DataView(page.buffer).getUint32(18, true));
	const inTime = await speak(0, 25);
	for (const before of [1, 2, 12]) {
		const { pages, whole } = await speak(before, 25), sent: Uint8Array[] = [];
		expect(String.fromCharCode(...pages[before].subarray(28, 36))).toBe('OpusHead'); // that is how it comes
		const send = headerFirst((page) => { sent.push(page); });
		for (const page of pages) send(page.slice());
		expect(sent.slice(0, 2)).toEqual(inTime.pages.slice(0, 2));
		expect(numbers(sent)).toEqual(sent.map((_, place) => place));
		expect(sent.map(whole)).toEqual(sent.map(() => true));
		const old = pages.map((page) => page.slice());
		for (const page of old) numberByKind(page);
		expect(numbers(old)).toEqual(old.map((_, place) => place === before ? 0 : place === before + 1 ? 1 : Math.max(place, 2)));
		for (const way of [sent, [A_HEAD, ...old]]) {
			const { seconds, loud } = await heard(way);
			expect(seconds).toBeGreaterThan(0.95);
			expect(loud).toBeWithin(0.25, 0.3); // a sine of 0.4
		}
	}
	// In time nothing is touched, and only the last ones of what was there too early go out.
	const row = (pages: Uint8Array[], early?: number) => {
		const sent: Uint8Array[] = [], send = headerFirst((page) => { sent.push(page); }, early);
		for (const page of pages) send(page);
		return sent;
	};
	expect(row(inTime.pages.map((page) => page.slice()))).toEqual(inTime.pages);
	const { pages } = await speak(12, 25), sent = row(pages, 5);
	expect([sent.length, sent[2]]).toEqual([pages.length - 7, pages[7]]);
});

test('a page that is no sound is silent, and the decoder goes on with the next one', async () => {
	const encoder = await codec('encoder'), decoder = await codec('decoder'), { Module } = decoder.scope;
	// By hand first: an error would be a number below zero.
	const room = Module._malloc(4 * 5760 + 8), opus = Module._opus_decoder_create(48000, 1, room);
	Module.HEAPU8.set(new TextEncoder().encode('OpusHead'), room);
	for (const _time of [1, 2]) expect(Module._opus_decode_float(opus, room, 8, room + 8, 5760, 0)).toBe(0);

	await encoder.send({ command: 'init', encoderSampleRate: 48000, originalSampleRate: 48000, numberOfChannels: 1, encoderFrameSize: 20, maxFramesPerPage: 2 });
	const tone = async (frames: number) => { for (let n = 0; n < frames; n++) await encoder.send({ command: 'encode', buffers: [Float32Array.from({ length: 960 }, (_, i) => 0.4 * Math.sin(2 * Math.PI * 440 * i / 48000))] }); };
	await tone(20);
	await encoder.send({ command: 'getHeaderPages' }); // too late: they come as pages 9 and 10
	await tone(31);
	const pages = encoder.outputs.filter((m) => m.message === 'page').map((m) => m.page as Uint8Array), broken = pages[20];
	broken.fill(0xff, 27 + broken[26]);
	await decoder.send({ command: 'init', decoderSampleRate: 48000, outputBufferSampleRate: 48000, bufferLength: 960 });
	for (const page of [A_HEAD, ...pages]) await decoder.send({ command: 'decode', pages: page });
	const pcm = decoder.outputs.filter(Array.isArray).flatMap((channels) => [...channels[0]] as number[]), sound = pages.length - 2;
	// Everything but the broken one and the first two, which have the numbers of a header.
	expect(pcm.length / 1920).toBeWithin(sound - 4, sound - 2);
	expect(Math.sqrt(pcm.reduce((sum, sample) => sum + sample * sample, 0) / pcm.length)).toBeWithin(0.25, 0.3);
});

test('an app that knows nothing of a lock is silent while a voice is locked, and plays it from the moment it comes in the open', async () => {
	const encoder = await codec('encoder');
	await encoder.send({ command: 'init', encoderSampleRate: 48000, originalSampleRate: 48000, numberOfChannels: 1, encoderFrameSize: 20, maxFramesPerPage: 2 });
	await encoder.send({ command: 'getHeaderPages' });
	for (let frame = 0; frame <= 100; frame++) await encoder.send({ command: 'encode', buffers: [Float32Array.from({ length: 960 }, (_, i) => 0.4 * Math.sin(2 * Math.PI * 440 * (frame * 960 + i) / 48000))] });
	const pages = encoder.outputs.filter((m) => m.message === 'page').map((m) => m.page as Uint8Array);
	const sending = { key: await frameKey(crypto.getRandomValues(new Uint8Array(32)), 0, 'encrypt'), next: 0 }, sender = { session: 'dm:user-1:user-2', user: 'user-1', device: 'a' };
	const locked = await Promise.all(pages.map(async (page, seq) => fromBase64((await sealPiece({ sessionId: sender.session, kind: 'audio', seq, payload: toBase64(page) }, sender, sending)).payload!)!));
	// Until January 2027 a voice without a head got no decoder at all. Since then it gets one that begins with a head of ours.
	for (const [behind, before] of [['', []], [DECODER_GOES_ON, [A_HEAD]]] as const) {
		const decoder = await codec('decoder', behind), sound = () => decoder.outputs.filter(Array.isArray).flatMap((channels) => [...channels[0]] as number[]);
		await decoder.send({ command: 'init', decoderSampleRate: 48000, outputBufferSampleRate: 48000, bufferLength: 960 });
		for (const piece of [...before, ...locked]) await decoder.send({ command: 'decode', pages: piece });
		expect(sound()).toEqual([]);
		for (const page of pages) await decoder.send({ command: 'decode', pages: page });
		const heard = sound();
		expect(heard.length / 48000).toBeWithin(1.9, 2.1);
		expect(Math.sqrt(heard.reduce((sum, sample) => sum + sample * sample, 0) / heard.length)).toBeWithin(0.25, 0.3); // a sine of 0.4
	}
});

test('a thin voice takes much less room, and the same decoder goes on with it in the middle of a word', async () => {
	/** So many seconds of something like a voice: a buzz with overtones that gets louder and quieter, and a hiss. */
	const speak = async (shape: VoiceShape, seconds: number) => {
		const encoder = await codec('encoder');
		await encoder.send({ command: 'init', encoderSampleRate: 48000, originalSampleRate: 48000, numberOfChannels: 1, ...VOICE_SHAPES[shape] });
		await encoder.send({ command: 'getHeaderPages' });
		for (let offset = 0; offset < seconds * 48000; offset += 960) await encoder.send({ command: 'encode', buffers: [Float32Array.from({ length: 960 }, (_, i) => {
			const time = (offset + i) / 48000, loud = 0.1 * (1 + Math.sin(2 * Math.PI * 4 * time));
			return loud * [1, 2, 3, 5, 8].reduce((sum, over) => sum + Math.sin(2 * Math.PI * 130 * over * time) / over, 0) + 0.01 * Math.sin(1e7 * time * time);
		})] });
		await encoder.send({ command: 'close' });
		return encoder.outputs.filter((m) => m.message === 'page').map((m) => m.page as Uint8Array);
	};
	const full = await speak('full', 6), thin = await speak('thin', 6), decoder = await codec('decoder');
	/** Bytes a second on the way: as text, with some words around each piece. The first two are the header. */
	const perSecond = (pages: Uint8Array[]) => pages.slice(2).reduce((sum, page) => sum + page.length * 4 / 3 + 110, 0) / 6;
	expect([full.length, thin.length]).toEqual([152, 52]);
	expect(perSecond(thin)).toBeLessThan(3_600);
	expect(perSecond(full)).toBeGreaterThan(perSecond(thin) * 2.5);

	await decoder.send({ command: 'init', decoderSampleRate: 48000, outputBufferSampleRate: 48000, bufferLength: 960 });
	const heard = async (pages: Uint8Array[]) => {
		decoder.outputs.length = 0;
		for (const pages_ of pages) await decoder.send({ command: 'decode', pages: pages_ });
		const pcm = decoder.outputs.filter(Array.isArray).flatMap((channels) => [...channels[0]] as number[]);
		return { seconds: pcm.length / 48000, loud: Math.sqrt(pcm.reduce((sum, sample) => sum + sample * sample, 0) / pcm.length) };
	};
	const before = await heard(full), after = await heard(thin);
	expect(before.seconds).toBeGreaterThan(5.9);
	expect(after.seconds).toBeGreaterThan(5.9);
	expect(after.loud / before.loud).toBeWithin(0.8, 1.2);
});
