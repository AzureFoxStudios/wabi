/**
 * Emoji that ship with Wabi, worked out from their shortcode alone.
 *
 * The emoji list (about 1 MB) loads when somebody first opens a picker, so a message must not
 * need it: without this, a new visitor read `:openmoji_1F602:` instead of seeing 😂.
 *
 * The OpenMoji pictures are fetched at build time and are not in Git. In a build that left them
 * out, every one of them showed as a broken picture; there the device's own emoji stands in.
 *
 * Plain TypeScript without stores, so it can be tested and used anywhere.
 */
const OPENMOJI_NAME = /^openmoji_([0-9A-F]{4,6}(?:-[0-9A-F]{4,6})*)$/;
const STICKER_NAME = /^twemoji_([a-z]+(?:-[a-z]+)*)$/;
const OPENMOJI_PICTURE = /\/openmoji\/png\/([0-9A-F]{4,6}(?:-[0-9A-F]{4,6})*)\.png(?:[?#].*)?$/;

/** The picture of a built-in shortcode (without its colons); null for any other name. */
export function builtInEmojiUrl(name: string): string | null {
	const openmoji = OPENMOJI_NAME.exec(name);
	if (openmoji) return `/openmoji/png/${openmoji[1]}.png`;
	const sticker = STICKER_NAME.exec(name);
	return sticker ? `/stickers/${sticker[1]}.png` : null;
}

/** The emoji character of an OpenMoji id; null for OpenMoji's own extras, which no device can draw. */
export function emojiCharacter(id: string): string | null {
	const points = id.split('-').map((part) => Number.parseInt(part, 16));
	const drawable = points.every((point) => point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xf8ff) && point < 0xf0000);
	return drawable ? String.fromCodePoint(...points) : null;
}

// OpenMoji PNGs are optional in self-hosted builds. Use the same native
// presentation in the picker, the hover strip and message reaction counts.
export function catalogCharacter(item: { id: string; name: string; isCustom?: boolean; source?: string }) {
	// Legacy catalog entries with a name but no source retain their image.
	if (item.isCustom || item.source !== 'openmoji') return null;
	const glyph = emojiCharacter(item.id);
	return glyph && glyph.length === 1 && !/[0-9*#]/.test(glyph) ? glyph + '\ufe0f' : glyph;
}

/** For an OpenMoji picture that did not load: the same emoji drawn with the device's own font. */
export function standInPicture(src: string): string | null {
	const id = OPENMOJI_PICTURE.exec(src)?.[1];
	const character = id ? emojiCharacter(id) : null;
	if (!character) return null;
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 72 72"><text x="36" y="38" font-size="56" text-anchor="middle" dominant-baseline="central">${character.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</text></svg>`;
	return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

/**
 * Watches the whole page, because emoji are drawn in many places (picker, messages, reactions).
 * Only `src` changes, so Svelte keeps the element it made. Returns the clean-up.
 */
export function watchMissingEmojiPictures(root: Document): () => void {
	const onError = (event: Event) => {
		const image = event.target as HTMLImageElement | null;
		if (image?.tagName !== 'IMG') return;
		const picture = standInPicture(image.src);
		if (picture) image.src = picture;
	};
	// Load errors do not bubble; they can only be caught on the way down.
	root.addEventListener('error', onError, true);
	return () => root.removeEventListener('error', onError, true);
}
