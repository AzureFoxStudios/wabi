import type { Emoji } from '$lib/socket';
import { stickerByName } from '$lib/stickers/catalog';
import { builtInEmojiUrl } from '$lib/builtInEmoji';
import { standardEmoji } from '$lib/emojiShortcodes';
import { previewUnicodeEmojiConversion } from '$lib/unicodeEmojis';

export interface SendBurstResult {
	allowed: boolean;
	updatedTimestamps: number[];
}

/** What a person asked Wabi to change in everything they write: a capital in front, shortcodes as emoji. */
export function processOutgoingText(
	text: string,
	options: { writeUpperCaseEnabled: boolean; unicodeEmojisEnabled: boolean; emojis: Emoji[] }
): string {
	const words = options.writeUpperCaseEnabled ? text.charAt(0).toUpperCase() + text.slice(1) : text;
	return options.unicodeEmojisEnabled && words.includes(':') ? previewUnicodeEmojiConversion(words, options.emojis).convertedText : words;
}

export function checkSendBurst(
	timestamps: number[],
	now: number,
	limit: number,
	windowMs: number
): SendBurstResult {
	const recent = timestamps.filter((t) => now - t < windowMs);
	if (recent.length >= limit) {
		return { allowed: false, updatedTimestamps: recent };
	}
	recent.push(now);
	return { allowed: true, updatedTimestamps: recent };
}

export function detectMessageKind(
	text: string,
	emojis: Emoji[]
): { type: 'text' } | { type: 'emoji'; emojiUrl?: string; emojiName?: string } {
	const trimmed = text.trim();
	const match = /^:(sticker\/(?:custom\/)?)?([\w+-]+):$/.exec(trimmed);
	const explicit = Boolean(match?.[1]);
	const name = match?.[2];
	if (name && match?.[1] === 'sticker/custom/') {
		const item = emojis.find(e => e.name === name && e.type === 'sticker' && (e.isCustom || e.source === 'custom'));
		return item ? { type: 'emoji', emojiUrl: item.url, emojiName: item.name } : { type: 'text' };
	}
	if (name && (explicit || !standardEmoji(name))) {
		const legacy = name.startsWith('twemoji_') ? builtInEmojiUrl(name) : null;
		const item = (explicit ? stickerByName(name) : undefined)
			?? emojis.find(e => e.name === name && e.type === 'sticker') ?? stickerByName(name)
			?? (legacy ? { name, url: legacy } : undefined);
		if (item && (explicit || !emojis.some(e => e.name === name && e.type !== 'sticker'))) {
			return { type: 'emoji', emojiUrl: item.url, emojiName: item.name };
		}
	}
	return { type: 'text' };
}
