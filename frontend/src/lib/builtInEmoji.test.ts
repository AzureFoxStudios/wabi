import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { builtInEmojiUrl, emojiCharacter, standInPicture, watchMissingEmojiPictures } from './builtInEmoji';

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
type Entry = { id: string; name: string; url: string };
const catalog: Entry[] = JSON.parse(read('../../static/openmoji/emojis.json'));
const stickers: Entry[] = JSON.parse(read('../../static/stickers/manifest.json'));

describe('built-in emoji without the emoji list', () => {
	test('every built-in shortcode gives the address the list gives', () => {
		expect(catalog.length).toBeGreaterThan(4000);
		expect(stickers.length).toBe(50);
		const wrong = [...catalog, ...stickers].filter((entry) => builtInEmojiUrl(entry.name) !== entry.url);
		expect(wrong.map((entry) => entry.name)).toEqual([]);
	});

	test('other names, and names that try to leave the folder, are not built-in', () => {
		for (const name of ['wave', 'openmoji_', 'openmoji_xyz', 'openmoji_1F602/..', 'twemoji_../x', 'twemoji_', 'constructor']) {
			expect(builtInEmojiUrl(name)).toBeNull();
		}
	});

	test('messages use it when the list does not know the name', () => {
		expect(read('./markdown.ts')).toContain('emojiByName.get(emoteName)?.url ?? builtInEmojiUrl(emoteName)');
	});
});

describe('a build without the OpenMoji pictures', () => {
	test('the character comes from the id, joined emoji included', () => {
		expect(emojiCharacter('1F602')).toBe('😂');
		expect(emojiCharacter('1F44D-1F3FB')).toBe('👍🏻');
		expect(emojiCharacter('0023-FE0F-20E3')).toBe('#️⃣');
	});

	test('OpenMoji extras have no character on any device', () => {
		expect(emojiCharacter('E000')).toBeNull();
		expect(emojiCharacter('F8FF')).toBeNull();
	});

	test('only a missing OpenMoji picture gets a stand-in', () => {
		expect(decodeURIComponent(standInPicture('https://chat.example/openmoji/png/1F602.png') ?? '')).toContain('>😂</text>');
		expect(standInPicture('/openmoji/png/E000.png')).toBeNull();
		expect(standInPicture('/uploads/photo.png')).toBeNull();
		expect(standInPicture(standInPicture('/openmoji/png/1F602.png') ?? '')).toBeNull();
	});

	test('the page swaps the picture once, and leaves other pictures alone', () => {
		const page = new EventTarget();
		const stop = watchMissingEmojiPictures(page as unknown as Document);
		const fail = (target: object) => {
			const event = new Event('error');
			Object.defineProperty(event, 'target', { value: target });
			page.dispatchEvent(event);
		};
		const emoji = { tagName: 'IMG', src: 'https://chat.example/openmoji/png/1F602.png' };
		const photo = { tagName: 'IMG', src: 'https://chat.example/uploads/photo.png' };
		fail(emoji);
		fail(photo);
		const swapped = emoji.src;
		expect(swapped).toStartWith('data:image/svg+xml,');
		fail(emoji);
		expect(emoji.src).toBe(swapped);
		expect(photo.src).toBe('https://chat.example/uploads/photo.png');
		stop();
		const later = { tagName: 'IMG', src: '/openmoji/png/1F602.png' };
		fail(later);
		expect(later.src).toBe('/openmoji/png/1F602.png');
	});

	test('the page watches from the start', () => {
		expect(read('../routes/+layout.svelte')).toContain('cleanupEmojiPictures = watchMissingEmojiPictures(document);');
	});
});
