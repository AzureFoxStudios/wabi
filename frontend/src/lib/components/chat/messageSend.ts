import type { Emoji, User } from '$lib/socket';
import { stickerByName } from '$lib/stickers/catalog';
import { builtInEmojiUrl } from '$lib/builtInEmoji';
import { standardEmoji } from '$lib/emojiShortcodes';
import { previewUnicodeEmojiConversion } from '$lib/unicodeEmojis';

export interface ProcessedText {
	text: string;
	blocked: boolean;
	reason?: string;
}

export interface SendBurstResult {
	allowed: boolean;
	updatedTimestamps: number[];
}

export function processOutgoingText(
	text: string,
	options: {
		writeUpperCaseEnabled: boolean;
		unicodeEmojisEnabled: boolean;
		emojis: Emoji[];
	}
): ProcessedText {
	let processed = text;
	if (options.writeUpperCaseEnabled) {
		processed = processed.charAt(0).toUpperCase() + processed.slice(1);
	}
	if (options.unicodeEmojisEnabled && processed.includes(':')) {
		processed = previewUnicodeEmojiConversion(processed, options.emojis).convertedText;
	}
	return { text: processed, blocked: false };
}

export function processAttachmentCaption(
	src: string,
	options: {
		maxLength: number;
		writeUpperCaseEnabled: boolean;
		unicodeEmojisEnabled: boolean;
		emojis: Emoji[];
	}
): string | null {
	if (!src.trim()) return '';
	let caption = src.trim();
	if (caption.length > options.maxLength) {
		caption = caption.slice(0, options.maxLength);
	}
	if (options.writeUpperCaseEnabled) {
		caption = caption.charAt(0).toUpperCase() + caption.slice(1);
	}
	if (options.unicodeEmojisEnabled && caption.includes(':')) {
		caption = previewUnicodeEmojiConversion(caption, options.emojis).convertedText;
	}
	return caption;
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

export function splitMessageForSending(text: string, chunkSize: number): string[] {
	if (text.length <= chunkSize) return [text];
	const chunks: string[] = [];
	let remaining = text;
	while (remaining.length > 0) {
		if (remaining.length <= chunkSize) {
			chunks.push(remaining);
			break;
		}
		let splitAt = chunkSize;
		const lastSpace = remaining.lastIndexOf(' ', chunkSize);
		if (lastSpace > chunkSize * 0.5) {
			splitAt = lastSpace;
		}
		chunks.push(remaining.slice(0, splitAt).trim());
		remaining = remaining.slice(splitAt).trim();
	}
	return chunks;
}

export function splitEntitiesForChunks(
	fullText: string,
	chunks: string[],
	entities: Array<{ type: string; offset: number; length: number }>
): Array<Array<{ type: string; offset: number; length: number }>> {
	const result: Array<Array<{ type: string; offset: number; length: number }>> = [];
	let offset = 0;
	for (const chunk of chunks) {
		const chunkEnd = offset + chunk.length;
		const chunkEntities = entities
			.filter((e) => e.offset >= offset && e.offset + e.length <= chunkEnd)
			.map((e) => ({ ...e, offset: e.offset - offset }));
		result.push(chunkEntities);
		offset = chunkEnd + 1;
	}
	return result;
}

export function formatFileMb(bytes: number): string {
	return (bytes / (1024 * 1024)).toFixed(2);
}

export function isAlbumEligibleFile(file: File): boolean {
	return file.type.startsWith('image/');
}

export function buildDefaultUploadAlbumName(channelName: string | undefined, messageInput: string): string {
	const base = channelName || 'upload';
	const snippet = messageInput.trim().slice(0, 40);
	return snippet ? `${base} - ${snippet}` : base;
}

export interface MediaAlbumScope {
	scopeType: string;
	scopeId: string | null;
}

export function getMediaAlbumScope(channel: { type: string; id: string } | undefined): MediaAlbumScope | null {
	if (!channel) return null;
	return {
		scopeType: channel.type === 'dm' ? 'dm' : 'channel',
		scopeId: channel.id
	};
}
