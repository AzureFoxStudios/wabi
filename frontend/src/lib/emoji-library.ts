import { getEmojiSearchTerms } from './emoji-store';
import { bundledSticker } from './stickers/catalog';
import { standardNames } from './emojiShortcodes';
import type { Emoji } from './socket-types';

export type EmojiLibraryCollection =
	| 'essentials'
	| 'recent'
	| 'favorites'
	| 'community'
	| 'library'
	| 'pack'
	| 'built-in'
	| 'all';

export type EssentialEmojiGroup = 'faces' | 'gestures' | 'hearts' | 'hype';
export type StickerGroup = 'feelings' | 'reactions' | 'social' | 'celebration';

export interface EmojiLibraryFilter {
	mode: 'emoji' | 'sticker';
	collection: EmojiLibraryCollection;
	query?: string;
	recentIds?: string[];
	favoriteIds?: string[];
	group?: string;
}

export interface EmojiLibraryGroupOption {
	id: string;
	label: string;
}

export const ESSENTIAL_EMOJI_GROUPS: Array<{
	id: EssentialEmojiGroup;
	label: string;
	ids: readonly string[];
}> = [
	{
		id: 'faces',
		label: 'Faces',
		ids: [
			'1F600', '1F603', '1F604', '1F601', '1F606', '1F605', '1F602', '1F923',
			'1F60A', '1F642', '1F609', '1F60D', '1F970', '1F618', '1F61C', '1F92A',
			'1F914', '1F928', '1F644', '1F610', '1F611', '1F62C', '1F614', '1F622',
			'1F62D', '1F620', '1F621', '1F92C', '1F631', '1F92F', '1F60E', '1F973',
			'1F480'
		]
	},
	{
		id: 'gestures',
		label: 'Gestures',
		ids: [
			'1F44D', '1F44E', '1F44F', '1F64C', '1F64F', '1F91D', '1F4AA', '1F44B',
			'270C', '1F91E', '1FAF6', '1F448', '1F449', '1F446', '1F447', '1F918',
			'1F919', '1F90C', '1F91F', '1F44C'
		]
	},
	{
		id: 'hearts',
		label: 'Hearts & social',
		ids: [
			'2764', '1FA77', '1F9E1', '1F49B', '1F49A', '1F499', '1F49C', '1F90E',
			'1F5A4', '1F90D', '1F495', '1F496', '1F497', '1F493', '1F494', '1F49E',
			'1F48C', '1F48B'
		]
	},
	{
		id: 'hype',
		label: 'Hype & useful',
		ids: [
			'1F525', '2728', '2B50', '1F4AF', '1F389', '1F38A', '1F381', '1F388',
			'1F382', '1F680', '1F4A1', '1F440', '1F4AC', '1F4A4', '2705', '274C',
			'26A0', '2757', '2753', '1F6A8', '1F514', '1F3AF', '1F3C6', '1F3B5'
		]
	}
];

const ESSENTIAL_IDS = ESSENTIAL_EMOJI_GROUPS.flatMap((group) => group.ids);
const ESSENTIAL_RANK = new Map(ESSENTIAL_IDS.map((id, index) => [id, index]));
const ESSENTIAL_GROUP_BY_ID = new Map(
	ESSENTIAL_EMOJI_GROUPS.flatMap((group) => group.ids.map((id) => [id, group.id] as const))
);

const STICKER_GROUPS: EmojiLibraryGroupOption[] = [
	{ id: 'feelings', label: 'Feelings' },
	{ id: 'reactions', label: 'Reactions' },
	{ id: 'social', label: 'Hearts & social' },
	{ id: 'celebration', label: 'Celebration' }
];

const STICKER_GROUP_RANK = new Map(STICKER_GROUPS.map((group, index) => [group.id, index]));

function labelFor(emoji: Emoji): string {
	return (emoji.displayName?.trim() || emoji.name.replace(/[_-]+/g, ' ')).toLowerCase();
}

interface SearchEntry {
	name: string;
	label: string;
	names: string[];
	terms: string[];
	haystack: string;
}

// Entries are immutable snapshots. Replacing one on server refresh naturally invalidates its index.
const index = new WeakMap<Emoji, SearchEntry>();
function searchable(item: Emoji): SearchEntry {
	let entry = index.get(item);
	if (entry) return entry;
	const names = item.isCustom || item.source === 'custom' || item.type === 'sticker' ? [] : standardNames(item.id);
	const terms = getEmojiSearchTerms(item, names);
	entry = {
		name: item.name.toLowerCase(),
		label: labelFor(item),
		names,
		terms,
		haystack: terms.join(' ') + ' ' + (item.artist?.toLowerCase() ?? '')
	};
	index.set(item, entry);
	return entry;
}

/** Build the same lazy index in short idle slices while browsing. A fast
 * typist may start earlier, in which case the search fills the missing rows. */
export function prepareEmojiSearch(catalog: readonly Emoji[]) {
	if (!catalog.length || typeof requestIdleCallback !== 'function') return;
	let position = 0;
	let task: number;
	function next(deadline: IdleDeadline) {
		const start = performance.now();
		do {
			for (let i = 0; i < 32 && position < catalog.length; i++) searchable(catalog[position++]);
		} while (position < catalog.length && deadline.timeRemaining() > 1 && performance.now() - start < 3);
		if (position < catalog.length) task = requestIdleCallback(next);
	}
	task = requestIdleCallback(next);
	return () => cancelIdleCallback(task);
}

/** Search across the selected source. The same order drives typing, the picker and reactions. */
export function searchEmojiLibrary(catalog: readonly Emoji[], query: string): Emoji[] {
	const raw = query.trim().toLowerCase().replace(/^:|:$/g, '');
	const alias = raw.replace(/\s+/g, '_');
	const normalized = raw === '-1' ? raw : raw.replace(/[_-]+/g, ' ').trim();
	const words = normalized.split(/\s+/).filter(Boolean);
	if (!words.length) return [];
	const results: Array<{ item: Emoji; rank: number }> = [];
	for (const item of catalog) {
		const { name, label, names, terms, haystack } = searchable(item);
		if (!haystack.includes(words[0]) || (words.length > 1 && !words.every(word => haystack.includes(word)))) continue;
		const rank = names.includes(alias) ? 0
			: name === raw || name === alias ? 1
			: label === normalized ? 2
			: names.some(value => value.startsWith(alias)) || name.startsWith(alias) || label.startsWith(normalized) ? 3
			: terms.includes(normalized) ? 4
			: 5;
		results.push({ item, rank });
	}
	return results.sort((a, b) => a.rank - b.rank || compareLibrary(a.item, b.item)).map(row => row.item);
}

const TONE = /-1F3F[B-F]/gi;
/** Two people in two tones are written as two people with a sign between them. The sign for both of them has an id of its own. */
const PAIRS = new Map([
	['1F468-200D-1F91D-200D-1F468', '1F46C'], // men holding hands
	['1F469-200D-1F91D-200D-1F468', '1F46B'], // woman and man holding hands
	['1F469-200D-1F91D-200D-1F469', '1F46D'], // women holding hands
	['1F9D1-200D-2764-200D-1F48B-200D-1F9D1', '1F48F'], // kiss
	['1F9D1-200D-2764-200D-1F9D1', '1F491'], // couple with heart
	['1FAF1-200D-1FAF2', '1F91D'] // handshake
]);
const isStandard = (emoji: Emoji): boolean => !emoji.isCustom && emoji.source !== 'custom' && (emoji.type || 'emoji') === 'emoji';
const isToned = (emoji: Emoji): boolean => isStandard(emoji) && emoji.id.search(TONE) > 0;
/** One hand in five skin tones is one emoji: this is the same for all of them. */
function signOf(emoji: Emoji): string {
	const plain = emoji.id.toUpperCase().replace(TONE, '').replace(/-FE0F/g, '');
	return isToned(emoji) ? PAIRS.get(plain) ?? plain : plain;
}

/** The skin tones of a catalog by their sign, and the signs it has without a tone. */
const signs = new WeakMap<readonly Emoji[], { plain: Set<string>; tones: Map<string, Emoji[]> }>();
function signsOf(catalog: readonly Emoji[]) {
	let known = signs.get(catalog);
	if (known) return known;
	known = { plain: new Set(), tones: new Map() };
	for (const emoji of catalog) {
		if (!isStandard(emoji)) continue;
		const sign = signOf(emoji);
		if (!isToned(emoji)) known.plain.add(sign);
		else if (!known.tones.get(sign)?.push(emoji)) known.tones.set(sign, [emoji]);
	}
	for (const list of known.tones.values()) list.sort((a, b) => a.id.length - b.id.length || a.id.localeCompare(b.id));
	signs.set(catalog, known);
	return known;
}

/** The other skin tones of an emoji, or nothing. */
export type ToneLookup = (emoji: Emoji) => Emoji[];
export function skinTones(catalog: readonly Emoji[]): ToneLookup {
	const { tones } = signsOf(catalog);
	return (emoji) => isStandard(emoji) ? (tones.get(signOf(emoji)) ?? []).filter((other) => other.id !== emoji.id) : [];
}

export const asksForTone = (query: string): boolean => /tone|\bskin\b|\b(?:light|medium|dark)\b/i.test(query.replace(/_/g, ' '));

/** Who types a skin tone gets it. Anybody else gets each sign once, and only when the sign itself was found: "ark" is no search for "dark". */
function onceEach(found: Emoji[], catalog: readonly Emoji[], query: string): Emoji[] {
	if (asksForTone(query)) return found;
	const { plain } = signsOf(catalog);
	return found.filter((emoji) => !isToned(emoji) || !plain.has(signOf(emoji)));
}

export function isEssentialEmoji(emoji: Emoji): boolean {
	return !emoji.isCustom && (emoji.type || 'emoji') === 'emoji' && ESSENTIAL_RANK.has(emoji.id);
}

export function getEssentialEmojiGroup(emoji: Emoji): EssentialEmojiGroup | null {
	return ESSENTIAL_GROUP_BY_ID.get(emoji.id) ?? null;
}

export function getStickerGroup(emoji: Emoji): StickerGroup {
	const value = `${emoji.name} ${emoji.displayName || ''}`.toLowerCase();
	if (/heart|hug|kiss|handshake|pray/.test(value)) return 'social';
	if (/party|balloon|fire|hundred|muscle|clap|gift|celebrat/.test(value)) return 'celebration';
	if (/thumb|eyes|skull|poop|no-evil|hear no evil|see no evil|speak no evil/.test(value)) return 'reactions';
	return 'feelings';
}

export function getBuiltInStickerGroups(catalog: Emoji[]): EmojiLibraryGroupOption[] {
	const available = new Set(
		catalog
			.filter((emoji) => (emoji.type || 'emoji') === 'sticker' && !emoji.isCustom)
			.map(getStickerGroup)
	);
	return STICKER_GROUPS.filter((group) => available.has(group.id as StickerGroup));
}

export function getCommunityGroups(catalog: Emoji[], mode: 'emoji' | 'sticker'): EmojiLibraryGroupOption[] {
	const values = new Set(
		catalog
			.filter((emoji) => (emoji.type || 'emoji') === mode && (emoji.isCustom || emoji.source === 'custom'))
			.map((emoji) => emoji.category?.trim() || 'custom')
	);
	return [...values]
		.sort((a, b) => a.localeCompare(b))
		.map((value) => ({ id: value, label: value.replace(/[_-]+/g, ' ').replace(/^./, (c) => c.toUpperCase()) }));
}

export function getEssentialEmojiCount(catalog: Emoji[]): number {
	return catalog.filter(isEssentialEmoji).length;
}

// Computing labels and classifying sticker artwork inside the sort comparator
// made broad searches cost several regex passes per item on every keystroke.
const sortKeys = new WeakMap<Emoji, { group: number; label: string }>();
function sortKey(item: Emoji) {
	let key = sortKeys.get(item);
	if (!key) {
		key = {
			group: item.type === 'sticker' ? STICKER_GROUP_RANK.get(getStickerGroup(item)) ?? 99 : 0,
			label: index.get(item)?.label ?? labelFor(item)
		};
		sortKeys.set(item, key);
	}
	return key;
}

function compareLibrary(a: Emoji, b: Emoji): number {
	const aEssential = ESSENTIAL_RANK.get(a.id);
	const bEssential = ESSENTIAL_RANK.get(b.id);
	if (aEssential !== undefined || bEssential !== undefined) {
		if (aEssential === undefined) return 1;
		if (bEssential === undefined) return -1;
		return aEssential - bEssential;
	}
	const left = sortKey(a), right = sortKey(b);
	return left.group - right.group || left.label.localeCompare(right.label);
}

export function sortEmojiLibrary(catalog: Emoji[], query = ''): Emoji[] {
	return query.trim() ? searchEmojiLibrary(catalog, query) : [...catalog].sort(compareLibrary);
}

export function filterEmojiLibrary(catalog: Emoji[], filter: EmojiLibraryFilter): Emoji[] {
	const recentIds = filter.recentIds || [];
	const favoriteIds = filter.favoriteIds || [];
	const modeEntries = catalog.filter((emoji) => (emoji.type || 'emoji') === filter.mode);
	const query = filter.query?.trim() || '';

	if (query) {
		return onceEach(searchEmojiLibrary(modeEntries, query), catalog, query);
	}

	let entries: Emoji[];
	switch (filter.collection) {
		case 'essentials':
			entries = modeEntries.filter(isEssentialEmoji);
			break;
		case 'recent':
		case 'favorites': {
			const byId = new Map(modeEntries.map(item => [item.id, item]));
			const ids = filter.collection === 'recent' ? recentIds : favoriteIds;
			entries = ids.map(id => byId.get(id)).filter((item): item is Emoji => Boolean(item));
			break;
		}
		case 'community':
			entries = modeEntries.filter((emoji) => emoji.isCustom || emoji.source === 'custom');
			break;
		case 'pack':
			entries = modeEntries.filter(emoji => {
				const sticker = bundledSticker(emoji.name, emoji.url);
				return sticker && (!filter.group || sticker.pack === filter.group);
			});
			break;
		case 'built-in':
			entries = modeEntries.filter(emoji => !emoji.isCustom && emoji.source !== 'custom' && !bundledSticker(emoji.name, emoji.url));
			break;
		case 'library':
			entries = modeEntries.filter((emoji) => !emoji.isCustom && emoji.source !== 'custom');
			break;
		case 'all':
		default:
			entries = modeEntries;
			break;
	}

	if (filter.group) {
		if (filter.collection === 'essentials') {
			entries = entries.filter((emoji) => getEssentialEmojiGroup(emoji) === filter.group);
		} else if (filter.collection === 'built-in' && filter.mode === 'sticker') {
			entries = entries.filter((emoji) => getStickerGroup(emoji) === filter.group);
		} else if (filter.collection === 'community') {
			entries = entries.filter((emoji) => (emoji.category?.trim() || 'custom') === filter.group);
		}
	}

	if (filter.collection === 'recent' || filter.collection === 'favorites' || filter.collection === 'pack') return entries;
	return sortEmojiLibrary(entries);
}
