import type { IconName } from './components/ui/icons';

/**
 * The glyph that leads a channel's name, per kind. A text channel has none: it typesets '#'.
 * One map, so a voice room or a stage looks the same in the sidebar, on Welcome and in pickers.
 */
const GLYPHS: Record<string, IconName> = {
	voice: 'voice',
	stage: 'present',
	announcement: 'megaphone',
	gallery: 'image',
	forum: 'forum',
	wiki: 'book',
	lore: 'box',
	planning: 'columns',
	group: 'users',
	dm: 'dm',
	// Welcome (the arrival page) is not a text channel.
	reception: 'home'
};

export function channelGlyph(type: string | null | undefined): IconName | null {
	return GLYPHS[type ?? ''] ?? null;
}

/** Kinds whose page has nowhere to put a message, so nothing can be shared or forwarded to them. */
const NO_MESSAGES = new Set(['wiki', 'forum', 'gallery', 'voice', 'reception', 'category']);

export function takesMessages(type: string | null | undefined): boolean {
	return !NO_MESSAGES.has(type ?? '');
}
