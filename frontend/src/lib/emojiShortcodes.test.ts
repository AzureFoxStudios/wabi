import { describe, expect, test } from 'bun:test';
import catalog from '../../static/openmoji/emojis.json';
import { nextStandardShortcode, standardEmoji, standardNames, suggestStandardEmoji } from './emojiShortcodes';
import { computeUnicodeEmojiConversion } from './unicodeEmojisCore';
import { detectMessageKind } from './components/chat/messageSend';
import { filterEmojiLibrary } from './emoji-library';
import type { Emoji } from './socket-types';

const bundled = catalog as Emoji[];
const sticker = (name: string): Emoji => ({ id: `emo_${name}`, name, url: `/uploads/${name}.png`, category: 'Wabi Sprouts', isCustom: true, source: 'custom', type: 'sticker' });
const pack = [sticker('joy'), sticker('seal_joy'), sticker('cat_joy'), sticker('otter_joy')];

function finish(text: string): string {
	for (let found = nextStandardShortcode(text); found; found = nextStandardShortcode(text)) {
		text = text.slice(0, found.start) + found.emoji + text.slice(found.end);
	}
	return text;
}

describe('standard emoji names', () => {
	test('the names people know', () => {
		for (const [name, emoji] of Object.entries({ joy: '😂', JOY: '😂', sob: '😭', fire: '🔥', thumbsup: '👍', '+1': '👍', '-1': '👎', rofl: '🤣', thinking: '🤔', tada: '🎉', heart: '❤️', face_with_tears_of_joy: '😂' })) {
			expect(standardEmoji(name), name).toBe(emoji);
		}
		expect(standardEmoji('openmoji_1F602')).toBe('😂');
		expect(standardEmoji('openmoji_nothing')).toBeUndefined();
		expect(standardEmoji('seal_joy')).toBeUndefined();
	});

	test('every name belongs to an emoji and a picture in the catalog', () => {
		const urls = new Set(bundled.map((emoji) => emoji.url));
		expect(standardNames('1F602')).toContain('joy');
		for (const letter of 'abcdefghijklmnopqrstuvwxyz') {
			for (const row of suggestStandardEmoji(letter, 5000)) expect(urls.has(row.url), row.name).toBe(true);
		}
	});

	test('a finished name in a draft becomes the emoji, and other colons stay', () => {
		expect(finish('ha :joy: :fire:!')).toBe('ha 😂 🔥!');
		expect(finish(':joy::joy:')).toBe('😂😂');
		for (const text of [':jo', ':seal_joy:', 'at 10:100:5', '`:joy:`', 'http://host:100:x', ':unknown_name:']) expect(finish(text)).toBe(text);
	});

	test('optional send conversion follows the same code, escape, URL and boundary rules', () => {
		const item: Emoji = { id: '1F600', name: 'test_face', type: 'emoji', category: 'default',
			isCustom: false, source: 'default', url: '/openmoji/png/1F600.png' };
		const entries = [item, { ...item, name: 'test_copy', type: 'sticker' as const }];
		const unchanged = '\x60:test_face:\x60 \\:test_face: https://a.test/:test_face: value:test_face: 10:10:00';
		const both = { convertDefault: true, convertOpenmoji: true };
		const typed = unchanged + ' :test_copy::test_face::test_face:';
		expect(computeUnicodeEmojiConversion(typed, entries, both)).toEqual({
			convertedTokens: 2, unknownTokens: 1, shortcodeCollisions: 0, convertedText: unchanged + ' :test_copy:😀😀'
		});
		expect(computeUnicodeEmojiConversion(typed, entries, { ...both, convertDefault: false }).convertedText).toBe(typed);
		expect(computeUnicodeEmojiConversion(typed, [{ ...item, url: '/openmoji/png/1F602.png' }], both).convertedText.endsWith('😂😂')).toBe(true);
	});

	// Such a character arrives as nothing, or as an empty box.
	test('no name stands for a character that no device can draw', () => {
		const names = [...'abcdefghijklmnopqrstuvwxyz'].flatMap((letter) => suggestStandardEmoji(letter, 5000).map((row) => row.name));
		expect(names.filter((name) => /[\ue000-\uf8ff]/.test(standardEmoji(name) ?? ''))).toEqual([]);
		expect(finish(':windows: :artstation:')).toBe(':windows: :artstation:');
		const both = { convertDefault: true, convertOpenmoji: true };
		expect(computeUnicodeEmojiConversion(':openmoji_E000: :openmoji_1F95A:', bundled, both).convertedText).toBe(':openmoji_E000: \u{1F95A}');
	});

	test('suggestions begin with the exact name', () => {
		expect(suggestStandardEmoji('joy', 8).map((row) => row.name)[0]).toBe('joy');
		expect(suggestStandardEmoji('', 8)).toEqual([]);
	});

	test('searching joy among emoji puts 😂 before the joystick, and stickers stay apart', () => {
		const all = [...bundled, ...pack];
		const found = filterEmojiLibrary(all, { mode: 'emoji', collection: 'essentials', query: 'joy' });
		expect(found[0].id).toBe('1F602');
		expect(found.some((emoji) => emoji.type === 'sticker')).toBe(false);
		const stickers = filterEmojiLibrary(all, { mode: 'sticker', collection: 'all', query: 'joy' });
		expect(stickers.map((emoji) => emoji.name).sort()).toEqual(['cat_joy', 'joy', 'otter_joy', 'seal_joy']);
	});

	test('a sticker called joy takes nothing over; its own name still sends it large', () => {
		expect(detectMessageKind(':joy:', pack)).toEqual({ type: 'text' });
		expect(detectMessageKind(':seal_joy:', pack)).toEqual({ type: 'emoji', emojiUrl: '/uploads/seal_joy.png', emojiName: 'seal_joy' });
	});
});
