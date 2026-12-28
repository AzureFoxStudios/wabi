import { readAsset } from './assets';
import { stickerWav } from './webp';
import type { Sticker } from './catalog';

let context: AudioContext | undefined;
let current: AudioBufferSourceNode | undefined;
const cache = new Map<string, AudioBuffer>();
let generation = 0;

async function decode(ctx: AudioContext, path: string, signal: AbortSignal) {
	const cached = cache.get(path);
	if (cached) return cached;
	const blob = await readAsset(path, signal);
	const bytes = await blob.arrayBuffer();
	const header = new TextDecoder('ascii').decode(bytes.slice(0, 12));
	if (!header.startsWith('RIFF') || !header.endsWith('WAVE')) throw new Error('Invalid sticker track');
	const decoded = await ctx.decodeAudioData(bytes);
	if (decoded.duration > 10 || decoded.numberOfChannels > 2) throw new Error('Invalid sticker track length');
	if (cache.size >= 8) cache.delete(cache.keys().next().value!);
	cache.set(path, decoded);
	return decoded;
}

// An uploaded sticker can only play its own short PCM track, after a click.
// Never put a user-supplied file in the shared bundled track cache or use it
// to select a second URL. The browser decodes no arbitrary audio containers.
function localBuffer(ctx: AudioContext, bytes: Uint8Array) {
	const wav = stickerWav(bytes);
	if (!wav) throw new Error('Invalid sticker cue');
	const view = new DataView(wav.buffer);
	const channels = view.getUint16(22, true);
	const frames = (wav.length - 44) / (2 * channels);
	const buffer = ctx.createBuffer(channels, frames, view.getUint32(24, true));
	for (let ch = 0; ch < channels; ch++) {
		const output = buffer.getChannelData(ch);
		for (let i = 0; i < frames; i++) output[i] = view.getInt16(44 + 2 * (i * channels + ch), true) / 65536;
	}
	return buffer;
}

/** A single finite buffer per play, even if the picture loops. A replay supersedes any pending cue. */
export async function prepareSound(item: Sticker | Uint8Array, signal: AbortSignal, manual: boolean) {
	const track = item instanceof Uint8Array ? item : item.track;
	if (!track || (!manual && (track instanceof Uint8Array || context?.state !== 'running'))) return;
	if (!context || context.state === 'closed') context = new AudioContext();
	const ctx = context;
	const turn = ++generation;
	current?.stop();
	// Start resume inside the gesture. Some webviews leave its promise pending
	// indefinitely. An unavailable cue must never prevent silent replay.
	const pending = new AbortController();
	const cancel = () => pending.abort();
	signal.addEventListener('abort', cancel, { once: true });
	const timer = setTimeout(cancel, 1500);
	let buffer: AudioBuffer;
	try {
		const bounded = new Promise<never>((_, reject) => {
			pending.signal.addEventListener('abort', () => reject(new Error('Sticker sound timed out')), { once: true });
			if (signal.aborted) cancel();
		});
		const resume = ctx.state === 'running' ? undefined : ctx.resume();
		const audio = typeof track === 'string' ? decode(ctx, track, pending.signal) : localBuffer(ctx, track);
		[buffer] = await Promise.race([Promise.all([audio, resume]), bounded]);
	} finally {
		clearTimeout(timer);
		signal.removeEventListener('abort', cancel);
		cancel();
	}
	return () => {
		if (turn !== generation || signal.aborted) return;
		if (ctx.state !== 'running') throw new Error('Playback needs a user gesture');
		const node = ctx.createBufferSource();
		node.buffer = buffer;
		node.connect(ctx.destination);
		node.onended = () => {
			signal.removeEventListener('abort', stop);
			node.disconnect();
			if (current === node) current = undefined;
		};
		function stop() { node.stop(); }
		node.start();
		current = node;
		signal.addEventListener('abort', stop, { once: true });
	};
}

/** Called only on a user gesture after opting in. */
export function enableStickerSound() {
	try {
		if (!context || context.state === 'closed') context = new AudioContext();
		void context.resume().catch(() => {});
	} catch { /* A silent fallback is always available. */ }
}
