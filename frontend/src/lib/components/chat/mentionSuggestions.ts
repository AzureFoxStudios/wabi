import type { User } from '$lib/socket';
import type { MessageEntity } from '$lib/socket-types';
import { channels } from '$lib/channelStore';
import { get } from 'svelte/store';
import { searchObjectRefs, slugify, type ObjectRefKind } from '$lib/objectRefRegistry';
import { searchCodeFiles, type ReferenceSection } from '$lib/referenceSources';
import { isBookFile } from '$lib/bookFile';
import { codeReferenceText } from '$lib/codeReferences';
import type { MentionSuggestion } from './types';
import type { GameSelection } from '$lib/games/model';
import { applyGameMention, suggestSharedGames } from './gameMentionSuggestions';

export type { MentionSuggestion } from './types';

/** Keep offline members available and prefer current presence over roster snapshots. */
export function mentionDirectory(members: User[], online: User[]): User[] {
 const directory = new Map<string, User>();
 for (const user of [...members, ...online]) directory.set(typeof user.dbUserId === 'number' && user.dbUserId > 0 ? `db:${user.dbUserId}` : `id:${user.id}`, user);
 return [...directory.values()];
}

export interface MentionResult {
	show: boolean;
	tokenStart: number;
	suggestions: MentionSuggestion[];
}

const OBJECT_KIND_BY_NS: Record<string, ObjectRefKind> = {
	f: 'forum_post',
	w: 'wiki_page',
	g: 'gallery_work',
	m: 'place'
};
const NS_BY_OBJECT_KIND = { forum_post: 'f', wiki_page: 'w', gallery_work: 'g' } as const;

/** `^`, `^gui`, `^w/gui` or `^c/#project/src/a` right before the cursor. Not the one in 2^10. */
const REFERENCE_AT_CARET = /(?:^|[\s(\[{>"'])\^(?:([fwgmcb])\/)?(\S*)$/;

/** The kinds of room whose contents are needed for what is being typed. */
export function referenceSectionsNeeded(beforeCaret: string): ReferenceSection[] {
	const typed = REFERENCE_AT_CARET.exec(beforeCaret);
	if (!typed) return [];
	// A book is a PDF or EPUB among the project files or in a gallery.
	if (typed[1] === 'b') return ['c', 'g'];
	if (typed[1]) return typed[1] === 'm' ? [] : [typed[1] as ReferenceSection];
	return typed[2] ? ['w', 'f', 'g'] : [];
}

function referenceMenu(): MentionSuggestion[] {
	const types = new Set<string | undefined>(get(channels).map((channel) => channel.type));
	return ([['w', 'wiki'], ['f', 'forum'], ['g', 'gallery'], ['c', 'lore'], ['b', 'lore gallery']] as const)
		.filter(([, type]) => type.split(' ').some((one) => types.has(one)))
		.map(([section]) => ({ key: `menu-${section}`, label: `^${section}/`, value: `^${section}/`, kind: 'reference_menu' as const }));
}

function codeSuggestions(query: string, limit: number, wants?: (path: string) => boolean): MentionSuggestion[] {
	const rooms = get(channels);
	return searchCodeFiles(query.replace(/^#/, ''), limit, wants).flatMap(({ channelId, project, path }) => {
		const room = rooms.find((channel) => channel.id === channelId);
		return room ? [{ key: `code-${channelId}-${path}`, label: path.slice(path.lastIndexOf('/') + 1), value: codeReferenceText(room, path, rooms), kind: 'code' as const, detail: `${project} · ${path}`, channelId, path }] : [];
	});
}

function channelSuggestions(query: string, limit: number): MentionSuggestion[] {
	const q = query.toLowerCase();
	return get(channels)
		.filter((c) => c.name.toLowerCase().includes(q))
		.slice(0, limit)
		.map((c) => ({
			key: `channel-${c.id}`,
			label: c.name,
			value: c.name,
			kind: 'channel' as const,
			detail: c.type ?? ''
		}));
}

function bookSuggestions(query: string, limit: number): MentionSuggestion[] {
	const inGalleries = objectSuggestions(query, Infinity, 'gallery_work').filter((suggestion) => isBookFile(suggestion.label));
	return [...codeSuggestions(query, limit, isBookFile), ...inGalleries].slice(0, limit);
}

function objectSuggestions(query: string, limit: number, kind?: ObjectRefKind): MentionSuggestion[] {
	const rooms = new Map(get(channels).map((channel) => [channel.id, channel.name]));
	return searchObjectRefs(query, limit, kind).map((rec) => ({
		key: `${rec.kind}-${rec.id}`,
		label: rec.title,
		// A title in Thai or another script leaves no slug.
		value: rec.kind === 'place' ? rec.slug : `${NS_BY_OBJECT_KIND[rec.kind]}/${rec.slug || slugify(rec.id)}`,
		targetId: rec.id,
		kind: rec.kind,
		channelId: rec.channelId,
		detail: rooms.get(rec.channelId) ? `#${rooms.get(rec.channelId)}` : rec.subtitle
	}));
}

export function computeMentionSuggestions(
	input: string,
	caret: number,
	users: User[],
	currentUserId: string | undefined,
	_placeRegistry?: Array<{ id: string; name: string }>,
	sharedGames: GameSelection[] = []
): MentionResult {
	const beforeCaret = input.slice(0, caret);

	const reference = REFERENCE_AT_CARET.exec(beforeCaret);
	// A path may hold # and @, so a link that has begun comes before those signs.
	if (reference && (reference[1] || !/[#@]/.test(reference[2]))) {
		const [, section, typed] = reference;
		const tokenStart = beforeCaret.lastIndexOf('^', caret - typed.length - 1);
		const token = beforeCaret.slice(tokenStart);
		const suggestions = (
			section === 'c' ? codeSuggestions(typed, 8)
				: section === 'b' ? bookSuggestions(typed, 8)
				: section ? objectSuggestions(typed, 8, OBJECT_KIND_BY_NS[section])
				: typed ? objectSuggestions(typed, 8) : referenceMenu()
			// What is already written in full needs no list, and Enter sends it.
		).filter((suggestion) => suggestion.kind !== 'code' || suggestion.value !== token);
		return { show: suggestions.length > 0, tokenStart, suggestions };
	}

	// Detect the last trigger char: @ (user) # (channel).
	const lastAt = beforeCaret.lastIndexOf('@');
	const lastHash = beforeCaret.lastIndexOf('#');
	const triggers = [
		{ ch: '@', idx: lastAt, mode: 'user' as const },
		{ ch: '#', idx: lastHash, mode: 'channel' as const }
	];
	// Only consider the nearest trigger before the caret.
	triggers.sort((a, b) => b.idx - a.idx);
	const trigger = triggers[0];
	if (!trigger || trigger.idx < 0) {
		return { show: false, tokenStart: -1, suggestions: [] };
	}
	const after = beforeCaret.slice(trigger.idx + 1);
	if (/\s/.test(after)) {
		return { show: false, tokenStart: -1, suggestions: [] };
	}
	const query = after.toLowerCase();

	if (trigger.mode === 'user') {
		if (query === 'game' || query.startsWith('game:')) {
			const gameQuery = query.startsWith('game:') ? query.slice(5) : '';
			const suggestions = suggestSharedGames(gameQuery, sharedGames);
			return { show: suggestions.length > 0, tokenStart: trigger.idx, suggestions };
		}
		const begins = (u: { username: string; handle?: string }) => u.username.toLowerCase().startsWith(query) || Boolean(u.handle?.toLowerCase().startsWith(query));
		const suggestions: MentionSuggestion[] = users
			.filter((u) => u.id !== currentUserId)
			.filter((u) => (u.username.toLowerCase().includes(query) || u.handle?.toLowerCase().includes(query)))
			// A name that begins with the letters comes before one that only has them somewhere.
			.sort((a, b) => Number(begins(b)) - Number(begins(a)))
			.slice(0, 8)
			.map((u) => ({
				key: `user-${u.id}`,
				label: u.username,
				value: u.username,
				kind: 'user' as const,
				detail: u.handle ? `@${u.handle}` : undefined
			}));
		return { show: suggestions.length > 0, tokenStart: trigger.idx, suggestions };
	}

	const suggestions = channelSuggestions(query, 8);
	return { show: suggestions.length > 0, tokenStart: trigger.idx, suggestions };
}

function mentionPrefix(kind: MentionSuggestion['kind']): string {
	if (kind === 'channel') return '#';
	if (kind === 'game') return '@';
	if (kind === 'user' || kind === 'special' || kind === 'place') return '@';
	// forum_post / wiki_page / gallery_work use caret object refs
	return '^';
}

function toMessageEntityKind(
	kind: MentionSuggestion['kind']
): MessageEntity['kind'] {
	if (kind === 'code' || kind === 'reference_menu') return 'user';
	// Protocol MessageEntityKind has no "special"; treat as user mention.
	if (kind === 'special') return 'user';
	if (kind === 'game') return 'user';
	return kind;
}

export function applyMentionToInput(
	input: string,
	entities: MessageEntity[],
	suggestion: MentionSuggestion,
	tokenStart: number,
	caret: number
): { input: string; entities: MessageEntity[]; cursor: number } {
	const before = input.slice(0, tokenStart);
	const after = input.slice(caret);
	if (suggestion.kind === 'game') {
		return applyGameMention(input, entities, suggestion, tokenStart, caret);
	}
	if (suggestion.kind === 'reference_menu' || suggestion.kind === 'code') {
		// The menu's row opens the next list; a file is a link by its text alone.
		const text = suggestion.kind === 'code' ? `${suggestion.value} ` : suggestion.value;
		const shift = text.length - (caret - tokenStart);
		return {
			input: before + text + after,
			entities: entities.filter((e) => e.end <= tokenStart || e.start >= caret).map((e) => (e.start >= caret ? { ...e, start: e.start + shift, end: e.end + shift } : e)),
			cursor: tokenStart + text.length
		};
	}
	const mentionText = `${mentionPrefix(suggestion.kind)}${suggestion.value} `;
	const newInput = before + mentionText + after;
	const cursor = before.length + mentionText.length;
	const mentionEntity: MessageEntity = {
		kind: toMessageEntityKind(suggestion.kind),
		start: tokenStart,
		end: tokenStart + mentionText.length - 1,
		// Prefer place/object id when present; else value/label for users/channels.
		targetId: suggestion.place?.id ?? suggestion.targetId ?? suggestion.value ?? suggestion.label,
		label: suggestion.label,
		displayText: mentionText.trimEnd(),
		layerId: suggestion.poi?.layerId ?? null,
		poiId: suggestion.poi?.id ?? null
	};
	const delta = mentionText.length - (caret - tokenStart);
	const newEntities: MessageEntity[] = entities
		.filter((e) => e.start < tokenStart || e.start >= caret)
		.map((e): MessageEntity => {
			if (e.start >= caret) {
				return { ...e, start: e.start + delta, end: e.end + delta };
			}
			return e;
		});
	newEntities.push(mentionEntity);
	newEntities.sort((a, b) => a.start - b.start || a.end - b.end);
	return { input: newInput, entities: newEntities, cursor };
}
