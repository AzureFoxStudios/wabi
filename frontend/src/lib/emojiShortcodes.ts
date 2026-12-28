/** The names people type are available even before the picker loads its image catalog. */
import { EMOJI_SHORTCODE_NAMES } from './emojiShortcodeNames';
import { EMOJI_TONE_GROUPS } from './emojiToneGroups';
import type { Emoji } from './socket-types';

const unicodeByName = new Map<string, string>();
const namesById = new Map<string, string[]>();
const plainId = (id: string) => id.toUpperCase().replace(/-FE0F/g, '');

export interface StandardEmojiMatch {
	id: string;
	name: string;
	url: string;
}
const byInitial = new Map<string, StandardEmojiMatch[]>();

function register(id: string, names: string[]): void {
	const points = id.split('-').map((part) => Number.parseInt(part, 16));
	if (points.length === 1 && points[0] < 0x1f000) points.push(0xfe0f);
	const character = String.fromCodePoint(...points);
	const unique = [...new Set(names)].filter(name => name && !unicodeByName.has(name));
	if (!unique.length) return;
	namesById.set(plainId(id), unique);
	const url = '/openmoji/png/' + id + '.png';
	for (const name of unique) {
		unicodeByName.set(name, character);
		const rows = byInitial.get(name[0]) ?? [];
		rows.push({ id, name, url });
		byInitial.set(name[0], rows);
	}
}

for (const entry of EMOJI_SHORTCODE_NAMES.split(' ')) {
	const [id, list] = entry.split('=');
	register(id, list.split(','));
}

// Templates are drawn from the catalog, so unsupported permutations never appear.
// Long descriptive names and the familiar _tone1 through _tone5 spellings coexist.
const tones = ['light', 'medium_light', 'medium', 'medium_dark', 'dark'];
function toneId(index: number) { return '-1F3F' + 'BCDEF'[index]; }
for (const entry of EMOJI_TONE_GROUPS.trim().split(' ')) {
	const [template, raw] = entry.split('=');
	const name = raw.replace(/!$/, '');
	const base = namesById.get(plainId(template.replaceAll('*', ''))) ?? [];
	for (const [i, first] of tones.entries()) {
		// Cut at the places where a skin tone goes: one, or two for a pair of people.
		const [start, middle, end] = template.split('*');
		const variant = start + toneId(i) + middle;
		if (end !== undefined) {
			for (const [j, second] of tones.entries()) {
				if (i === j && raw.endsWith('!')) continue;
				register(variant + toneId(j) + end, [
					name + '_tone' + (i + 1) + '_tone' + (j + 1),
					name + '_' + first + '_skin_tone_' + second + '_skin_tone'
				]);
			}
		} else {
			register(variant, [
				...[name, ...base].map(alias => alias + '_tone' + (i + 1)),
				name + '_' + first + '_skin_tone'
			]);
		}
	}
}

for (const rows of byInitial.values()) {
	rows.sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name));
}

/** Standard names always outrank uploads. Keep older openmoji_ ids readable. */
export function standardEmoji(name: string): string | undefined {
	const key = name.toLowerCase();
	const known = key.startsWith('openmoji_') ? namesById.get(plainId(key.slice(9)))?.[0] : key;
	return known && unicodeByName.get(known);
}

export function standardNames(id: string): string[] {
	return namesById.get(plainId(id)) ?? [];
}

export function suggestStandardEmoji(query: string, limit: number): StandardEmojiMatch[] {
	const wanted = query.toLowerCase();
	if (!wanted || limit <= 0) return [];
	const found = new Map<string, StandardEmojiMatch>();
	for (const row of byInitial.get(wanted[0]) ?? []) {
		if (!row.name.startsWith(wanted) || found.has(row.id)) continue;
		found.set(row.id, row);
		if (found.size === limit) break;
	}
	return [...found.values()];
}

const customIndex = new WeakMap<readonly Emoji[], Map<string, Emoji[]>>();
function customEmotes(catalog: readonly Emoji[]) {
	let index = customIndex.get(catalog);
	if (!index) {
		index = new Map();
		for (const item of catalog) {
			if (item.type === 'sticker' || !(item.isCustom || item.source === 'custom') || !item.name) continue;
			const initial = item.name[0].toLowerCase();
			const group = index.get(initial) ?? [];
			group.push(item);
			index.set(initial, group);
		}
		for (const group of index.values()) group.sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name));
		customIndex.set(catalog, index);
	}
	return index;
}

/** A pre-existing custom name that overlaps a standard alias stays selectable explicitly. */
export function emoteToken(item: Pick<Emoji, 'name' | 'isCustom' | 'type' | 'source'>): string {
	const custom = item.isCustom || item.source === 'custom';
	const unicode = standardEmoji(item.name);
	if (!custom && item.type !== 'sticker' && unicode) return unicode;
	return ':' + (custom && unicode ? 'custom/' : '') + item.name + ':';
}

export function suggestEmotes(query: string, catalog: readonly Emoji[], limit = 12): Emoji[] {
	const customOnly = query.startsWith('custom/');
	const key = (customOnly ? query.slice(7) : query).toLowerCase();
	if (!key || limit <= 0) return [];
	const standard: Emoji[] = customOnly ? [] : suggestStandardEmoji(key, limit).map(row => ({
		...row, category: 'default', type: 'emoji', source: 'openmoji', isCustom: false
	}));
	const matches: Emoji[] = [];
	for (const item of customEmotes(catalog).get(key[0]) ?? []) {
		if (!item.name.toLowerCase().startsWith(key) || (!customOnly && standardEmoji(item.name))) continue;
		matches.push(item);
		if (matches.length >= limit && item.name.length > key.length) break;
	}
	const rank = (item: Emoji) => item.name === query ? 0 : item.name.toLowerCase() === key ? 1 : 2;
	return [...standard, ...matches].sort((a, b) => rank(a) - rank(b) || a.name.length - b.name.length ||
		Number(a.isCustom) - Number(b.isCustom) || a.name.localeCompare(b.name)).slice(0, limit);
}

// Ignore escaped punctuation, URLs, Markdown code spans and fenced code. Track delimiters
// in one pass, including unfinished code while typing, instead of rescanning the prefix.
const PARTS = /\\.|\b(?:https?|ftp|wss?):\/\/[^\s`]+|`+|^ {0,3}~{3,}|:([a-zA-Z0-9_+-]+):/gm;
export interface ShortcodeEdit { start: number; end: number; emoji: string }
export function scanShortcodes(
	text: string, stopAfterFirst = false, resolve: (name: string) => string | undefined = standardEmoji
): { edits: ShortcodeEdit[]; inCode: boolean } {
	const edits: ShortcodeEdit[] = [];
	let fence = '';
	let end = -1;
	for (const match of text.matchAll(PARTS)) {
		const token = match[0];
		const at = match.index;
		if (token.startsWith('\\')) continue;
		if (!match[1]) {
			if (token.includes('://')) continue;
			const marker = token.trimStart();
			if (!fence) fence = marker;
			else if (fence[0] === marker[0] && (marker.length === fence.length || (fence.length >= 3 && marker.length >= fence.length))) fence = '';
			continue;
		}
		if (fence || (at !== end && at > 0 && /[\w:/]/.test(text[at - 1]))) continue;
		const emoji = resolve(match[1]);
		end = at + token.length;
		if (!emoji) continue;
		edits.push({ start: at, end, emoji });
		if (stopAfterFirst) break;
	}
	return { edits, inCode: Boolean(fence) };
}
export function nextStandardShortcode(text: string): ShortcodeEdit | null {
	return scanShortcodes(text, true).edits[0] ?? null;
}
