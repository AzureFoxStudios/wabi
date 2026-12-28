import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { bundledSticker, bundledStickers, namesPicture, packs, packFiles, loadPacks, stickerToken } from './catalog';
import { webpAnimation, withPlayback, stickerWav } from './webp';
import { detectMessageKind } from '../components/chat/messageSend';
import { filterEmojiLibrary } from '../emoji-library';
import { filterReactionEmojis } from '../reactionEmojiOptions';

const read = (path: string) => readFileSync(new URL('../../../static' + path, import.meta.url));
describe('sticker catalog and wire compatibility', () => {
	test('a message needs both the name and asset, and can never override an audio path', () => {
		const [first, second] = bundledStickers;
		expect(bundledSticker(first.name, first.url)?.track).toMatch(/\.wav$/);
		for (const path of [second.url, first.url + '?track=foo', 'https://external.example' + first.url, '/uploads/file.webp']) {
			expect(bundledSticker(first.name, path)).toBeUndefined();
		}
		expect(bundledSticker(second.name, first.url)).toBeUndefined();
		expect(() => packFiles({ ...packs[0] })).toThrow();
		for (const id of ['../private', 'a/..', 'a?b', '//third.test/x', 'a%2Fb']) {
			expect(() => loadPacks([{ ...packs[0], id }])).toThrow();
			expect(() => loadPacks([{ ...packs[0], items: [{ ...packs[0].items[0], id }] }])).toThrow();
		}
		expect(() => loadPacks([packs[0], packs[0]])).toThrow();
	});

	test('typed sticker names work before opening the picker without replacing custom emotes', () => {
		const item = bundledStickers[0];
		expect(detectMessageKind(':' + item.name + ':', [])).toMatchObject({ type: 'emoji', emojiUrl: item.url });
		expect(detectMessageKind(':twemoji_heart:', [])).toMatchObject({ type: 'emoji', emojiUrl: '/stickers/heart.png' });
		expect(detectMessageKind(':' + item.name + ': hello', [])).toEqual({ type: 'text' });
		expect(detectMessageKind(':' + item.name + ':', [{ ...item, type: 'emoji', isCustom: true }])).toEqual({ type: 'text' });
		expect(filterReactionEmojis(bundledStickers, '', 'all')).toHaveLength(0);
		expect(filterEmojiLibrary(bundledStickers, { mode: 'sticker', collection: 'pack', query: 'umbrella' })[0].name).toBe('pals_shelter');
	});

	test('each animation exports to a single upload without losing image bytes or its cue', () => {
		for (const item of bundledStickers) {
			const bytes = read(item.url);
			expect(bytes.readUInt32LE(4) + 8).toBe(bytes.length);
			if (item.motion === 'still') continue;
			const loops = item.motion === 'once' ? 1 : 0;
			const cue = item.track ? read(item.track) : undefined;
			const download = withPlayback(bytes, loops, cue);
			expect(webpAnimation(download)).toEqual({
				durationMs: item.durationMs, loops, track: cue && stickerWav(cue)
			});
			expect(Buffer.from(withPlayback(download, loops))).toEqual(bytes);
		}
	});

	test('all tracks are real, distinct, non-silent, finite PCM WAV files', () => {
		const cues = bundledStickers.flatMap(item => item.track ? [read(item.track)] : []);
		expect(cues.length).toBeGreaterThanOrEqual(4);
		expect(new Set(cues.map(data => data.toString('base64'))).size).toBe(cues.length);
		for (const wav of cues) {
			expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
			expect(wav.toString('ascii', 8, 12)).toBe('WAVE');
			expect(wav.readUInt16LE(20)).toBe(1);
			expect(wav.readUInt16LE(22)).toBe(1);
			expect(wav.readUInt32LE(24)).toBe(24000);
			const start = wav.indexOf('data') + 8;
			let peak = 0;
			for (let i = start; i < wav.length - 1; i += 2) peak = Math.max(peak, Math.abs(wav.readInt16LE(i)));
			expect(peak).toBeGreaterThan(1024);
			expect(peak).toBeLessThan(32767);
			expect(wav.length).toBeLessThan(512 * 1024);
		}
	});

	test('each frame sequence has the declared duration, transparency and native loop count', () => {
		for (const item of bundledStickers) {
			const data = read(item.url);
			const still = read(item.poster);
			expect(still.indexOf('ANMF')).toBe(-1);
			expect(data.length).toBeLessThanOrEqual(2 * 1024 * 1024);
			expect(data.toString('ascii', 8, 12)).toBe('WEBP');
			expect(data[20] & 16).toBe(16);
			let duration = 0, plays: number | undefined;
			for (let i = 12; i + 8 < data.length;) {
				const tag = data.toString('ascii', i, i + 4);
				const n = data.readUInt32LE(i + 4);
				if (tag === 'ANIM') plays = data.readUInt16LE(i + 12);
				if (tag === 'ANMF') duration += data.readUIntLE(i + 20, 3);
				i += 8 + n + (n & 1);
			}
			expect(plays).toBe(item.motion === 'once' ? 1 : item.motion === 'loop' ? 0 : undefined);
			expect(duration).toBe(item.durationMs);
		}
	});

	test('a sticker sent by its typed name is drawn as one, and an edited message as its words', () => {
		for (const item of bundledStickers) {
			const typed = stickerToken(item);
			expect(detectMessageKind(typed, [])).toEqual({ type: 'emoji', emojiUrl: item.url, emojiName: item.name });
			expect(namesPicture(typed, item.name)).toBe('sticker');
		}
		expect(namesPicture(':sticker/custom/pals_tea:', 'pals_tea')).toBe('sticker');
		expect(namesPicture(' :pals_tea: ', 'pals_tea')).toBe('emote');
		for (const words of ['', ':pals_tea: thanks', ':sticker/other:', 'pals_tea']) expect(namesPicture(words, 'pals_tea')).toBeNull();
	});
});
