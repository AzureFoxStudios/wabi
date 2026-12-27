/**
 * The names people know from other chat apps: `:joy:` is 😂. These names always mean the
 * standard emoji. A custom emote or a sticker with the same name never takes one over.
 */
import { EMOJI_SHORTCODE_NAMES } from './emojiShortcodeNames';

const unicodeByName = new Map<string, string>();
const namesById = new Map<string, string[]>();
/** The catalog's own spelling of the id, which is also the name of the picture. */
const pictures = new Map<string, string>();

/** An emoji's id without the marks that only ask for a colour picture. */
const plainId = (id: string) => id.toUpperCase().replace(/-FE0F/g, '');

for (const entry of EMOJI_SHORTCODE_NAMES.split(' ')) {
	const [id, list] = entry.split('=');
	const points = id.split('-').map((part) => Number.parseInt(part, 16));
	// The old symbols, such as the heart, are drawn as text without this mark.
	if (points.length === 1 && points[0] < 0x1f000) points.push(0xfe0f);
	const names = list.split(',');
	namesById.set(plainId(id), names);
	pictures.set(plainId(id), id);
	for (const name of names) unicodeByName.set(name, String.fromCodePoint(...points));
}

/** 😂 for `joy`, and for `openmoji_1F602`, the picker's own name; nothing for a name that is not a standard one. */
export function standardEmoji(name: string): string | undefined {
	const known = name.startsWith('openmoji_') ? namesById.get(plainId(name.slice(9)))?.[0] : name.toLowerCase();
	return known && unicodeByName.get(known);
}

/** All standard names of a bundled emoji, by its id in the catalog (`1F602`). */
export function standardNames(id: string): string[] {
	return namesById.get(plainId(id)) ?? [];
}

export interface StandardEmojiMatch {
	id: string;
	name: string;
	url: string;
}

/** Standard emoji whose name begins with `query`, one row each: an exact name first, then the shortest. */
export function suggestStandardEmoji(query: string, limit: number): StandardEmojiMatch[] {
	const wanted = query.toLowerCase();
	if (!wanted) return [];
	const found: StandardEmojiMatch[] = [];
	for (const [id, names] of namesById) {
		// The names are kept shortest first.
		const name = names.find((entry) => entry === wanted) ?? names.find((entry) => entry.startsWith(wanted));
		if (name) found.push({ id, name, url: `/openmoji/png/${pictures.get(id)}.png` });
	}
	return found
		.sort((a, b) => Number(b.name === wanted) - Number(a.name === wanted) || a.name.length - b.name.length || a.name.localeCompare(b.name))
		.slice(0, limit);
}

/** A name in the middle of a word, a time or an address is none: `10:100:5`. */
const SHORTCODE = /(?<![\w:/]):([a-zA-Z0-9_+-]+):/g;

/**
 * The first finished standard name in a draft, outside `code`: where it is and what it becomes.
 * One at a time, so that mentions in the draft can be moved along with each change.
 */
export function nextStandardShortcode(text: string): { start: number; end: number; emoji: string } | null {
	for (const match of text.matchAll(SHORTCODE)) {
		const emoji = standardEmoji(match[1]);
		if (!emoji) continue;
		if ((text.slice(0, match.index).split('`').length - 1) % 2 === 1) continue;
		return { start: match.index, end: match.index + match[0].length, emoji };
	}
	return null;
}
