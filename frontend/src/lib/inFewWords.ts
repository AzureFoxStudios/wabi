/**
 * A message in a few words, for the places that print one besides its own row: a quote, Activity,
 * Following, the pinned lists, the chat in the scratchpad tray, a report. messageQuote.ts decides
 * whether its own words may be shown; this says what stands there when they may not, and what a
 * message without words is.
 */
import { derived } from 'svelte/store';
import { _ } from './i18n';
import { channels } from './channelStore';
import { isImage, isVideo, parseAlbumAnnouncement } from './components/message/messageItemUtils';
import { emojis } from './emoji-store';
import { isSticker } from './emoteSize';
import { quotedWords, quoteState } from './messageQuote';
import { postWords } from './posts/openPost';
import type { Emoji, FileAttachment, Message } from './socket-types';
import { isCovered } from './spoilers';
import { bundledSticker, namesPicture } from './stickers/catalog';
import type { Translate } from './i18n/translate';

export type Told = Pick<Message, 'id' | 'text' | 'type'> &
	Partial<Pick<Message, 'isSpoiler' | 'e2eeUnreadable' | 'emojiName' | 'emojiUrl' | 'fileName' | 'fileUrl' | 'files' | 'attachmentEncryption'>>;

export interface FewWords {
	words: string;
	/** The message's own words. Others are about it, and are set quieter. */
	own: boolean;
}

/** An encrypted file says its kind itself; of any other its name does. */
function kindOf({ fileName, attachmentEncryption }: Partial<FileAttachment>): 'image' | 'video' | 'file' {
	const type = attachmentEncryption?.mimeType?.toLowerCase() ?? '';
	if (type.startsWith('image/') || isImage(fileName)) return 'image';
	return type.startsWith('video/') || isVideo(fileName) ? 'video' : 'file';
}

/**
 * Of a message in a channel followed on another server no more is known than its type and its text.
 * One sent without words has a line of the app there, and that still tells what it is.
 */
function appLine({ type, text, fileUrl, files }: Told): RegExpExecArray | null {
	if (type === 'gif') return /^Shared a GIF$/.exec(text ?? '');
	return type === 'file' && !fileUrl && !files?.length ? /^Shared(?:: (.+)| (\d+) files| a file)$/.exec(text ?? '') : null;
}

function whatItIs(message: Told, named: 'emote' | 'sticker' | null, list: Emoji[], t: Translate): string {
	// The same letters in every language.
	if (message.type === 'gif') return 'GIF';
	if (message.type === 'emoji') {
		const name = message.emojiName ?? '';
		const sticker = named === 'sticker' || Boolean(bundledSticker(name, message.emojiUrl)) || isSticker(name, list);
		return t(sticker ? 'emoji_tab.type_sticker' : 'emoji_tab.type_emoji');
	}
	const line = appLine(message);
	if (line?.[2]) return t('lore_channel.files_many', { values: { count: Number(line[2]) } });
	const files: Partial<FileAttachment>[] = message.files?.length ? message.files : message.fileUrl ? [message] : line ? [{ fileName: line[1] }] : [];
	if (!files.length) {
		const album = parseAlbumAnnouncement(message.text);
		return album ? `${t('media_albums.album_label')}: ${album.name}` : t('messages.message');
	}
	const kinds = files.map(kindOf);
	if (kinds.every((kind) => kind === 'image')) return t(files.length === 1 ? 'wb.export_image' : 'gallery.filter_images');
	if (files.length > 1) return t('lore_channel.files_many', { values: { count: files.length } });
	if (kinds[0] === 'video') return t('gallery.filter_video');
	return files[0].fileName || t('messages.file');
}

/**
 * The words somebody wrote. Files sent without any carry a line the app put there, and so does an
 * album: English for everybody, and the message itself does not show it either.
 */
const typedWords = (message: Told): string =>
	parseAlbumAnnouncement(message.text) || appLine(message) ? '' : postWords(message as Message, message.text ?? '');

/**
 * `$inFewWords(message, channelId)`, with the channel it is in: a channel can cover everything.
 * A store of a function, as `$inkFor` is, so a place that prints one follows the language, the
 * covers and the stickers by itself. `filtered`: its words after this person's word filter. The cover
 * goes by the words as they were sent.
 */
export const inFewWords = derived(
	[_, isCovered, channels, emojis],
	([$_, $isCovered, $channels, $emojis]) => (sent: Told, channelId: string, filtered = sent.text): FewWords => {
		const roomCovered = $channels.find((channel) => channel.id === channelId)?.forceSpoiler === true;
		const state = quoteState(sent, $isCovered, roomCovered);
		if (state !== 'open') return { words: $_(state === 'sealed' ? 'messages.opening_encrypted' : 'gallery.spoiler'), own: false };
		const message = filtered === sent.text ? sent : { ...sent, text: filtered };
		// A sticker is sent as its name between colons. An edit changes the words and not the type:
		// after one, the words are what the message says (as in MessageContent).
		const named = message.type === 'emoji' && message.emojiUrl ? namesPicture(message.text ?? '', message.emojiName ?? '') : null;
		// One that cannot be opened on this device carries a sentence about that in place of its words.
		const typed = named ? '' : typedWords(message);
		if (typed.trim()) return { words: quotedWords(typed), own: !message.e2eeUnreadable };
		return { words: whatItIs(message, named, $emojis, $_), own: false };
	}
);
