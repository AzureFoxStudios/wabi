import { composerPostingBlocked } from './components/chat/composerPrivacy';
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

/** Kinds with nowhere to put a message (a folder is a channel of the kind "category"), so nothing can be shared or forwarded to them. */
const NO_MESSAGES = new Set(['category', 'wiki', 'forum', 'gallery', 'voice', 'reception']);

/** Whether this person can put a message there. Announcements take them from staff only, and the server refuses the others. */
export function takesMessages(type: string | null | undefined, highestRole: string | null | undefined): boolean {
	return !NO_MESSAGES.has(type ?? '') && !composerPostingBlocked(type, highestRole);
}

/** Rooms that take messages some other way than through a message box, where something waits to be sent. */
const NO_MESSAGE_BOX = new Set(['category', 'planning', 'lore']);
export const hasMessageBox = (type: string | null | undefined): boolean => !NO_MESSAGE_BOX.has(type ?? '');
