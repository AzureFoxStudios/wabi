/**
 * The emoji to browse, in sections to jump to: what this person uses, what this server made,
 * then the standard groups in the order phones use. Of the 4284 bundled pictures 1898 are listed.
 * The rest are skin colours of a listed one and OpenMoji's extras: search still has them, the
 * skin colours behind their sign, and old messages still show them.
 */
import type { Emoji } from './socket-types';

/** Each group with the emoji that stands for it on a jump button. */
export const EMOJI_GROUPS = [
	{ id: 'smileys', icon: '1F600' },
	{ id: 'people', icon: '1F44B' },
	{ id: 'nature', icon: '1F43B' },
	{ id: 'food', icon: '1F354' },
	{ id: 'travel', icon: '1F697' },
	{ id: 'activities', icon: '26BD' },
	{ id: 'objects', icon: '1F4A1' },
	{ id: 'symbols', icon: '1F523' },
	{ id: 'flags', icon: '1F3C1' }
] as const;

export type EmojiSectionId = 'recent' | 'favorites' | 'community' | (typeof EMOJI_GROUPS)[number]['id'];

export interface EmojiSection {
	id: EmojiSectionId;
	items: Emoji[];
}

/** Sections without any emoji are left out, so every jump button leads somewhere. */
export function emojiSections(catalog: readonly Emoji[], own: { recentIds?: string[]; favoriteIds?: string[] } = {}): EmojiSection[] {
	const byId = new Map<string, Emoji>();
	const community: Emoji[] = [];
	const groups = new Map<string, Emoji[]>(EMOJI_GROUPS.map(({ id }) => [id, []]));
	for (const emoji of catalog) {
		if ((emoji.type || 'emoji') !== 'emoji') continue;
		byId.set(emoji.id, emoji);
		if (emoji.isCustom || emoji.source === 'custom') community.push(emoji);
		else if (emoji.group) groups.get(emoji.group)?.push(emoji);
	}
	const kept = (ids: string[] = []) => ids.flatMap((id) => byId.get(id) ?? []);
	const label = (emoji: Emoji) => emoji.displayName?.trim() || emoji.name;
	const sections: EmojiSection[] = [
		{ id: 'recent', items: kept(own.recentIds) },
		{ id: 'favorites', items: kept(own.favoriteIds) },
		{ id: 'community', items: community.sort((a, b) => label(a).localeCompare(label(b))) },
		...EMOJI_GROUPS.map(({ id }) => ({ id, items: groups.get(id)!.sort((a, b) => a.order! - b.order!) }))
	];
	return sections.filter((section) => section.items.length > 0);
}
