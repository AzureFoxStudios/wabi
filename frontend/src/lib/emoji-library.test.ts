import { describe, expect, test } from 'bun:test';
import catalog from '../../static/openmoji/emojis.json';
import stickers from '../../static/stickers/manifest.json';
import {
	filterEmojiLibrary,
	getBuiltInStickerGroups,
	getCommunityGroups,
	getEssentialEmojiCount,
	isEssentialEmoji,
	skinTones
} from './emoji-library';
import type { Emoji } from './socket-types';

const bundled = catalog as Emoji[];
const bundledStickers = stickers as Emoji[];
const custom: Emoji[] = [
	{ id: 'community-wave', name: 'wave', displayName: 'Wave', url: '/wave.png', category: 'Reactions', isCustom: true, source: 'custom' },
	{ id: 'community-hug', name: 'hug', displayName: 'Big hug', url: '/hug.png', category: 'Characters', isCustom: true, source: 'custom', type: 'sticker' }
];

describe('emoji library organization', () => {
	test('ships a substantial everyday emoji set without exposing the whole catalog by default', () => {
		const count = getEssentialEmojiCount(bundled);
		expect(count).toBeGreaterThanOrEqual(70);
		expect(count).toBeLessThan(140);

		const essentials = filterEmojiLibrary(bundled, { mode: 'emoji', collection: 'essentials' });
		expect(essentials).toHaveLength(count);
		expect(essentials.every(isEssentialEmoji)).toBe(true);
		expect(essentials.length).toBeLessThan(bundled.length / 20);
	});

	test('global search ignores the current collection so obscure emoji remain reachable', () => {
		const results = filterEmojiLibrary(bundled, {
			mode: 'emoji',
			collection: 'essentials',
			query: 'mahjong red dragon'
		});
		expect(results.some((emoji) => emoji.id === '1F004')).toBe(true);
	});

	const find = (query: string) => filterEmojiLibrary(bundled, { mode: 'emoji', collection: 'all', query }).map((emoji) => emoji.id);
	test('a hand comes once, and its skin tones wait behind it', () => {
		const hearts = find('heart');
		expect(hearts.filter((id) => id.startsWith('1FAF6'))).toEqual(['1FAF6']);
		expect(new Set(hearts).size).toBe(hearts.length);
		const behind = skinTones(bundled);
		expect(behind(bundled.find((emoji) => emoji.id === '1FAF6')!).map((emoji) => emoji.id)).toEqual(['B', 'C', 'D', 'E', 'F'].map((tone) => `1FAF6-1F3F${tone}`));
		expect(behind(bundled.find((emoji) => emoji.id === '1F600')!)).toEqual([]);
	});
	test('who types a skin tone gets it, and "ark" is no search for "dark"', () => {
		expect(find('heart hands dark skin tone')[0]).toBe('1FAF6-1F3FF');
		expect(find('thumbs_up_tone5')).toContain('1F44D-1F3FF');
		expect(find('ark')).not.toContain('1F44D-1F3FF');
		expect(find('ark')).not.toContain('1F44D');
	});
	test('two people in two skin tones wait behind the sign for both', () => {
		const behind = skinTones(bundled);
		for (const [query, sign] of [['heart', '1F491'], ['kiss', '1F48F'], ['handshake', '1F91D'], ['men holding hands', '1F46C'], ['women holding hands', '1F46D'], ['woman and man holding hands', '1F46B']]) {
			const found = find(query);
			expect(found).toContain(sign);
			expect(found.filter((id) => /-1F3F[B-F]/.test(id))).toEqual([]);
			expect(behind(bundled.find((emoji) => emoji.id === sign)!)).toHaveLength(25);
		}
	});
	test('recent and favorites preserve the user order', () => {
		const ids = ['1F44D', '1F602', '2764'];
		const recent = filterEmojiLibrary(bundled, { mode: 'emoji', collection: 'recent', recentIds: ids });
		expect(recent.map((emoji) => emoji.id)).toEqual(ids);
		const favorites = filterEmojiLibrary(bundled, { mode: 'emoji', collection: 'favorites', favoriteIds: [...ids].reverse() });
		expect(favorites.map((emoji) => emoji.id)).toEqual([...ids].reverse());
	});

	test('community folders come from server-provided categories', () => {
		expect(getCommunityGroups(custom, 'emoji')).toEqual([{ id: 'Reactions', label: 'Reactions' }]);
		expect(getCommunityGroups(custom, 'sticker')).toEqual([{ id: 'Characters', label: 'Characters' }]);
	});

	test('built-in sticker set is split into a few useful browsing groups', () => {
		const groups = getBuiltInStickerGroups(bundledStickers);
		expect(groups.map((group) => group.id)).toEqual(['feelings', 'reactions', 'social', 'celebration']);
		const reactions = filterEmojiLibrary(bundledStickers, { mode: 'sticker', collection: 'built-in', group: 'reactions' });
		expect(reactions.length).toBeGreaterThan(0);
		expect(reactions.some((emoji) => emoji.name.includes('thumbs-up'))).toBe(true);
	});
});
