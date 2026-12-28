import { expect, test } from 'bun:test';
import catalog from '../../static/openmoji/emojis.json';
import { filterEmojiLibrary } from './emoji-library';
import { EMOJI_GROUPS, emojiSections } from './emojiGroups';
import type { Emoji } from './socket-types';

const bundled = catalog as Emoji[];
const wave: Emoji = { id: 'c1', name: 'wave', url: '/wave.png', category: 'custom', isCustom: true, source: 'custom' };

test('the standard groups come in the usual order, without skin colours and extras', () => {
	const sections = emojiSections(bundled);
	expect(sections.map((section) => section.id)).toEqual(EMOJI_GROUPS.map((group) => group.id));
	const listed = sections.flatMap((section) => section.items);
	expect(listed).toHaveLength(1898);
	expect(new Set(listed.map((emoji) => emoji.id)).size).toBe(1898);
	expect(listed.some((emoji) => /1F3F[B-F]/.test(emoji.id) && emoji.id.includes('-'))).toBe(false);
	expect(sections[0].items[0].id).toBe('1F600');
	expect(sections.at(-1)!.items.some((emoji) => emoji.displayName === 'flag: Thailand')).toBe(true);
	for (const { id, icon } of EMOJI_GROUPS) expect(sections.find((section) => section.id === id)!.items.some((emoji) => emoji.id === icon)).toBe(true);
});

test('own emoji come first, and empty sections are left out', () => {
	const sections = emojiSections([...bundled, wave], { recentIds: ['1F602', 'gone', 'c1'], favoriteIds: [] });
	expect(sections.slice(0, 3).map((section) => section.id)).toEqual(['recent', 'community', 'smileys']);
	expect(sections[0].items.map((emoji) => emoji.id)).toEqual(['1F602', 'c1']);
	expect(sections[1].items).toEqual([wave]);
});

test('what is not listed is still found by search', () => {
	const extra = bundled.find((emoji) => emoji.displayName === 'artstation')!;
	expect(extra.group).toBeUndefined();
	expect(filterEmojiLibrary(bundled, { mode: 'emoji', collection: 'essentials', query: 'artstation' }).map((emoji) => emoji.id)).toContain(extra.id);
});
