import { builtInEmojiUrl } from './builtInEmoji';
import type { Emoji } from './socket-types';

/**
 * A message that is nothing but emotes shows them large: one is the largest, and each further one
 * makes them all a little smaller, down to the size they have between words. The sizes themselves
 * are in `styles/stream.css`, one line for each count.
 *
 * It is worked out from the drawn message (what `parseMessage` returns), so it counts what a reader
 * sees: `:joy:` and 😂 alike, a name nobody uploaded as words. Messages sent long ago get it too.
 */

/** With more emotes than this, a message shows them at their normal size. */
export const LARGE_EMOTES = 8;

// One picture character. The old symbols, such as ❤, count without the mark that asks for a colour
// picture, because many keyboards leave it out; ©, ™ and the arrows only count with it.
const PICTURE = String.raw`(?!\p{RI})(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}(?=\uFE0F)|(?=[\u2600-\u{1FFFF}])\p{Extended_Pictographic})(?!\uFE0E)[\uFE0F\p{EMod}]*[\u{E0020}-\u{E007F}]*`;
// What people see as one: a flag, a key such as 1️⃣, and pictures joined to one, such as a family.
const STANDARD = String.raw`\p{RI}{2}|[0-9#*]\uFE0F?\u20E3|${PICTURE}(?:\u200D${PICTURE})*`;
/** The two classes `parseMessage` gives to uploaded emotes. A photo in a message has neither. */
const UPLOADED = String.raw`<img (?=(?:[^>"]|"[^"]*")*? class="(?:emoji-inline|emote[ "]))(?:[^>"]|"[^"]*")*>`;
/** What may stand around and between emotes: spaces, lines and the cover of a spoiler. */
const BETWEEN = String.raw`(?:\s|\u200B|&nbsp;|</?p>|<br>|<span class="spoiler" data-spoiler="true">|</span>)+`;
const NEXT = new RegExp(`(${UPLOADED}|${STANDARD})|${BETWEEN}`, 'uy');

/**
 * How many emotes the message holds, from 1 to `LARGE_EMOTES`. Undefined when it holds anything
 * else, or more of them: then they have their normal size.
 */
export function largeEmotes(html: string): number | undefined {
	let count = 0;
	NEXT.lastIndex = 0;
	// Ends at the first word, so an ordinary message costs next to nothing.
	while (NEXT.lastIndex < html.length) {
		const found = NEXT.exec(html);
		if (!found) return undefined;
		if (found[1] && ++count > LARGE_EMOTES) return undefined;
	}
	return count || undefined;
}

/** A sticker is larger than an emote. An emote goes before a sticker of the same name, as in `detectMessageKind`. */
export function isSticker(name: string, list: Pick<Emoji, 'name' | 'type'>[]): boolean {
	const named = list.filter((emoji) => emoji.name === name);
	return named.length > 0 ? named.every((emoji) => emoji.type === 'sticker') : Boolean(builtInEmojiUrl(name)?.startsWith('/stickers/'));
}
