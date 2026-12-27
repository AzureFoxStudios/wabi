/**
 * A custom animated sticker stays one WebP upload with one set of access rules.
 * WBS1 is a Wabi-specific optional RIFF chunk, after the WebP image data. It
 * contains one canonical PCM WAV, never a URL, markup or a decoder instruction.
 * See RFC 9649 §2.7.1.6 (unknown chunks). Ordinary WebP viewers show the image.
 */
const tag = 'WBS1';
export const maxStickerBytes = 2 * 1024 * 1024;
export const maxCueSeconds = 5;

function ascii(data: Uint8Array, offset: number, count = 4) {
	return String.fromCharCode(...data.subarray(offset, offset + count));
}

function put(data: Uint8Array, offset: number, text: string) {
	for (let i = 0; i < text.length; ++i) data[offset + i] = text.charCodeAt(i);
}

interface Chunk { id: string; start: number; size: number }
const view = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset, data.byteLength);

function chunks(data: Uint8Array, form: 'WEBP' | 'WAVE'): Chunk[] | undefined {
	if (data.length < 12 || data.length > maxStickerBytes || ascii(data, 0) !== 'RIFF' || ascii(data, 8) !== form) return;
	const bytes = view(data);
	if (bytes.getUint32(4, true) !== data.length - 8) return;
	const result = [];
	for (let i = 12; i < data.length;) {
		if (i + 8 > data.length || result.length >= 1024) return;
		const size = bytes.getUint32(i + 4, true);
		const end = i + 8 + size + (size & 1);
		if (end > data.length) return;
		result.push({ id: ascii(data, i), start: i + 8, size });
		i = end;
	}
	return result;
}

/** Accept bounded 16-bit PCM only. Discard WAV tags, software and recording metadata. */
export function stickerWav(data: Uint8Array): Uint8Array<ArrayBuffer> | undefined {
	const blocks = chunks(data, 'WAVE');
	if (!blocks) return;
	const formats = blocks.filter(b => b.id === 'fmt ');
	const payloads = blocks.filter(b => b.id === 'data');
	if (formats.length !== 1 || payloads.length !== 1 || formats[0].size < 16) return;
	const meta = formats[0].start;
	const { start, size } = payloads[0];
	const input = view(data);
	const channels = input.getUint16(meta + 2, true);
	const rate = input.getUint32(meta + 4, true);
	const frame = channels * 2;
	if (input.getUint16(meta, true) !== 1 || input.getUint16(meta + 14, true) !== 16 ||
		(channels !== 1 && channels !== 2) || rate < 8000 || rate > 48000 ||
		input.getUint16(meta + 12, true) !== frame || input.getUint32(meta + 8, true) !== rate * frame ||
		size < frame || size % frame !== 0 || size > frame * rate * maxCueSeconds) return;
	const wav = new Uint8Array(44 + size);
	const out = view(wav);
	put(wav, 0, 'RIFF');
	out.setUint32(4, wav.length - 8, true);
	put(wav, 8, 'WAVEfmt ');
	out.setUint32(16, 16, true);
	wav.set(data.subarray(meta, meta + 16), 20);
	put(wav, 36, 'data');
	out.setUint32(40, size, true);
	wav.set(data.subarray(start, start + size), 44);
	return wav;
}

export interface WebpAnimation {
	loops: number;
	durationMs: number;
	track?: Uint8Array<ArrayBuffer>;
}

function animation(data: Uint8Array) {
	const blocks = chunks(data, 'WEBP');
	if (!blocks || blocks[0]?.id !== 'VP8X' || blocks[0].size !== 10 || !(data[20] & 2)) return;
	const control = blocks.filter(block => block.id === 'ANIM');
	const tracks = blocks.filter(block => block.id === tag);
	if (control.length !== 1 || control[0].size !== 6 || tracks.length > 1 ||
		(tracks.length && tracks[0] !== blocks.at(-1))) return;
	let durationMs = 0, frames = 0;
	for (const block of blocks) {
		if (block.id !== 'ANMF') continue;
		if (block.start < control[0].start || block.size < 16) return;
		const at = block.start + 12;
		durationMs += data[at] + 256 * data[at + 1] + 65536 * data[at + 2];
		frames++;
	}
	if (!frames) return;
	const loopOffset = control[0].start + 4;
	const last = tracks[0];
	return {
		loopOffset, imageEnd: last ? last.start - 8 : data.length, durationMs,
		loops: view(data).getUint16(loopOffset, true),
		track: last ? stickerWav(data.subarray(last.start, last.start + last.size)) : undefined
	};
}

export function webpAnimation(data: Uint8Array): WebpAnimation | undefined {
	const info = animation(data);
	if (!info) return;
	const { loops, durationMs, track } = info;
	return { loops, durationMs, track };
}

/** Change only the loop field, container length and optional sound. No image re-encoding. */
export function withPlayback(data: Uint8Array, loops: number, cue?: Uint8Array): Uint8Array<ArrayBuffer> {
	const info = animation(data);
	if (!info || !Number.isInteger(loops) || loops < 0 || loops > 0xffff) throw new Error('Invalid animation');
	const wav = cue && stickerWav(cue);
	if (cue && !wav) throw new Error('Invalid sticker track');
	const total = info.imageEnd + (wav ? 8 + wav.length : 0);
	if (total > maxStickerBytes) throw new RangeError('Sticker exceeds upload limit');
	const output = new Uint8Array(total);
	output.set(data.subarray(0, info.imageEnd));
	const out = view(output);
	out.setUint32(4, total - 8, true);
	out.setUint16(info.loopOffset, loops, true);
	if (wav) {
		put(output, info.imageEnd, tag);
		out.setUint32(info.imageEnd + 4, wav.length, true);
		output.set(wav, info.imageEnd + 8);
	}
	return output;
}
