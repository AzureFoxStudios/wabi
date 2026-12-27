import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { maxStickerBytes, stickerWav, webpAnimation, withPlayback } from './webp';

const asset = (base: string) => readFileSync(new URL('../../../static/stickers/parcel-pals/' + base, import.meta.url));
const picture = asset('airmail.webp');
const cue = asset('tea.wav');

describe('a custom sticker and its sound stay one ordinary WebP upload', () => {
	test('adding, changing and removing a cue preserves every original image byte', () => {
		expect(webpAnimation(picture)).toEqual({ loops: 0, durationMs: 2000, track: undefined });
		const once = withPlayback(picture, 1, cue);
		expect(webpAnimation(once)).toEqual({ loops: 1, durationMs: 2000, track: stickerWav(cue) });
		const other = withPlayback(once, 0, asset('cheers.wav'));
		expect(webpAnimation(other)?.track).toEqual(stickerWav(asset('cheers.wav')));
		expect(Buffer.from(withPlayback(other, 0))).toEqual(picture);
		expect(webpAnimation(picture)?.track).toBeUndefined();
	});

	test('unknown, malformed or non-PCM tracks do not become audio', () => {
		const wav = Buffer.from(stickerWav(cue)!);
		expect(wav.subarray(36, 40).toString()).toBe('data');
		for (const [at, value] of [[0, 0], [4, 0], [16, 15], [20, 3], [22, 8], [24, 0], [28, 5], [32, 4], [34, 8], [40, 1]]) {
			const copy = Buffer.from(wav);
			copy.writeUInt16LE(value, at);
			expect(stickerWav(copy), 'field ' + at).toBeUndefined();
		}
		const long = Buffer.concat([wav, Buffer.alloc(48000 * 5)]);
		long.writeUInt32LE(long.length - 8, 4);
		long.writeUInt32LE(long.length - 44, 40);
		expect(stickerWav(long)).toBeUndefined();
		expect(() => withPlayback(picture, 1, long)).toThrow();
		for (const input of [new Uint8Array(0), picture.subarray(0, -1), cue, asset('heart.webp')]) {
			expect(webpAnimation(input)).toBeUndefined();
			expect(() => withPlayback(input, 0, wav)).toThrow();
		}
		for (const loops of [-1, 65536, 0.1, NaN]) expect(() => withPlayback(picture, loops)).toThrow();
		const truncated = withPlayback(picture, 1, wav);
		truncated[truncated.length - wav.length] = 0;
		expect(webpAnimation(truncated)?.track).toBeUndefined();
	});

	test('the 2 MiB upload cap includes sound and padding', () => {
		const full = Buffer.alloc(maxStickerBytes);
		full.set(picture);
		full.writeUInt32LE(full.length - 8, 4);
		full.write('EXIF', picture.length);
		full.writeUInt32LE(full.length - picture.length - 8, picture.length + 4);
		expect(webpAnimation(full)?.durationMs).toBe(2000);
		expect(() => withPlayback(full, 0, cue)).toThrow(RangeError);
	});
});
