import { scanShortcodes } from './emojiShortcodes';
import type { Emoji } from './socket-types';

export type UnicodeEmojiSource = 'default' | 'openmoji';

export interface UnicodeEmojiConversionSettings {
	convertDefault: boolean;
	convertOpenmoji: boolean;
}

export interface UnicodeEmojiConversionPreview {
	convertedText: string;
	convertedTokens: number;
	unknownTokens: number;
	shortcodeCollisions: number;
}

// Catalog snapshots are replaced on refresh. A preference change selects
// a different map, so old custom names cannot carry between servers.
const maps = new WeakMap<Emoji[], Map<number, ReturnType<typeof buildUnicodeMap>>>();

function parseCodepointSequence(sequence: string): string | null {
	const parts = sequence
		.split('-')
		.map((part) => part.trim())
		.filter(Boolean);
	if (parts.length === 0) return null;

	const codepoints: number[] = [];
	for (const part of parts) {
		if (!/^[0-9a-fA-F]{1,6}$/.test(part)) return null;
		const value = Number.parseInt(part, 16);
		if (!Number.isFinite(value) || value < 0 || value > 0x10ffff) return null;
		codepoints.push(value);
	}

	try {
		return String.fromCodePoint(...codepoints);
	} catch {
		return null;
	}
}

function extractCodepointSequence(emoji: Emoji): string | null {
	const urlMatch = emoji.url.match(
		/\/([0-9a-fA-F]+(?:-[0-9a-fA-F]+)*)\.(?:png|svg|webp|gif)(?:[?#].*)?$/i
	);
	if (urlMatch?.[1]) return urlMatch[1];

	if (emoji.name.startsWith('openmoji_')) {
		const openmojiCodepoint = emoji.name.slice('openmoji_'.length);
		return openmojiCodepoint || null;
	}

	return null;
}

function resolveEmojiSource(emoji: Emoji): UnicodeEmojiSource | null {
	if (emoji.isCustom || emoji.source === 'custom' || emoji.type === 'sticker') return null;
	if (emoji.source === 'openmoji' || emoji.name.startsWith('openmoji_')) {
		return 'openmoji';
	}
	return 'default';
}

function isSourceEnabled(
	source: UnicodeEmojiSource,
	settings: UnicodeEmojiConversionSettings
): boolean {
	if (source === 'openmoji') return settings.convertOpenmoji;
	return settings.convertDefault;
}

function resolveEmojiUnicode(emoji: Emoji): string | null {
	const codepointSequence = extractCodepointSequence(emoji);
	if (!codepointSequence) return null;
	return parseCodepointSequence(codepointSequence);
}

function buildUnicodeMap(
	emojiCatalog: Emoji[],
	settings: UnicodeEmojiConversionSettings
): { unicodeByShortcode: Map<string, string>; collisionCount: number } {
	const unicodeByShortcode = new Map<string, string>();
	let collisionCount = 0;
	for (const emoji of emojiCatalog) {
		const source = resolveEmojiSource(emoji);
		if (!source || !isSourceEnabled(source, settings)) continue;
		const shortcode = emoji.name?.trim();
		if (!shortcode) continue;
		const unicode = resolveEmojiUnicode(emoji);
		if (!unicode) continue;
		const existingUnicode = unicodeByShortcode.get(shortcode);
		if (existingUnicode) {
			if (existingUnicode !== unicode) {
				collisionCount += 1;
			}
			continue;
		}
		unicodeByShortcode.set(shortcode, unicode);
	}
	return { unicodeByShortcode, collisionCount };
}

export function computeUnicodeEmojiConversion(
	text: string,
	emojiCatalog: Emoji[],
	settings: UnicodeEmojiConversionSettings
): UnicodeEmojiConversionPreview {
	const key = Number(settings.convertDefault) + 2 * Number(settings.convertOpenmoji);
	let sourceMaps = maps.get(emojiCatalog);
	if (!sourceMaps) maps.set(emojiCatalog, sourceMaps = new Map());
	let index = sourceMaps.get(key);
	if (!index) sourceMaps.set(key, index = buildUnicodeMap(emojiCatalog, settings));
	const { unicodeByShortcode, collisionCount } = index;
	if (unicodeByShortcode.size === 0) {
		return {
			convertedText: text,
			convertedTokens: 0,
			unknownTokens: 0,
			shortcodeCollisions: collisionCount
		};
	}

	let unknownTokens = 0;
	const { edits } = scanShortcodes(text, false, shortcode => {
		const unicode = unicodeByShortcode.get(shortcode);
		if (!unicode) unknownTokens++;
		return unicode;
	});
	let start = 0;
	let convertedText = '';
	for (const edit of edits) {
		convertedText += text.slice(start, edit.start) + edit.emoji;
		start = edit.end;
	}
	return {
		convertedText: convertedText + text.slice(start),
		convertedTokens: edits.length,
		unknownTokens,
		shortcodeCollisions: collisionCount
	};
}
