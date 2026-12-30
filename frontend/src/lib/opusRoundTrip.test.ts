import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { VOICE_SHAPES, type VoiceShape } from './relayAudioCapture';

/** Execute the shipped worker glue AND real libopus WASM with a minimal
 * worker host. This tests codecs, not physical devices, CSP or audibility. */
async function codec(kind: 'encoder' | 'decoder') {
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
	runInNewContext('var Module={wasmBinary:wasmBytes};\n' + readFileSync(new URL(`${kind}Worker.min.js`, root), 'utf8'), scope);
	await scope.Module.mainReady;
	return { outputs, send: async (data: any) => {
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

test('a thin voice takes an eighth of the room, and the same decoder goes on with it in the middle of a word', async () => {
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
