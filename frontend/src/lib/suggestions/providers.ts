import { emoteToken, scanShortcodes, standardEmoji, suggestEmotes } from '$lib/emojiShortcodes';
import { bundledStickers, stickerToken } from '$lib/stickers/catalog';
import { getMatchingCommands } from '$lib/commands';
import { matchingBotCommands, type BotCommand } from '$lib/botCommands';
import { mediaUrl } from '$lib/mediaUrl';
import { settingsCommandChoices } from '$lib/commands/settingsCommands';
import type { Emoji } from '$lib/socket-types';
import type { MentionSuggestion } from '$lib/components/chat/types';
import type { SuggestionKind, SuggestionRow } from './navigation';
import { matchRank, ranked } from './matching';

export interface Completion extends SuggestionRow {
	insert: string;
	mention?: MentionSuggestion;
	again?: boolean;
	/** Picking the row runs the line, so the host submits it. */
	runs?: boolean;
	/** Host transactions that must also adjust text after the cursor, e.g. a note alias. */
	apply?: () => void;
}
export interface CompletionBatch {
	kind: SuggestionKind;
	start: number;
	items: Completion[];
}
export interface CompletionContext {
	before: string;
	atEnd?: boolean;
	catalog: readonly Emoji[];
	mentions: () => { tokenStart: number; suggestions: MentionSuggestion[] };
	hint: (item: MentionSuggestion) => string;
	/** Those of the bots in the channel that is written in. */
	botCommands?: readonly BotCommand[];
}
export type SuggestionProvider = (request: CompletionContext) => CompletionBatch | null;

export const commandProvider: SuggestionProvider = ({ before, atEnd, botCommands = [] }) => {
	// After the name, only the settings commands have choices to list.
	if (!/^\/[^\s]*$/.test(before) && !(before.startsWith('/') && settingsCommandChoices(before))) return null;
	return {
		kind: 'command', start: 0,
		items: [
			...getMatchingCommands(before).map(command => {
				// With words behind the caret the line is more than the command: it is filled in and not run.
				const runs = Boolean(command.runs && atEnd);
				const insert = '/' + command.name + (runs ? '' : ' ');
				return {
					key: command.name, label: command.choice ?? '/' + command.name, detail: command.description,
					hint: command.usage.slice(command.name.length + 1).trim(), insert,
					runs, again: !command.runs && Boolean(settingsCommandChoices(insert))
				};
			}),
			...matchingBotCommands(before, botCommands).map((command) => ({
				key: `bot-${command.botUserId}-${command.name}`, label: command.typed, detail: command.description,
				hint: command.botName, insert: command.typed + ' ', bot: { name: command.botName, picture: mediaUrl(command.picture) }
			}))
		]
	};
};

export const emoteProvider: SuggestionProvider = ({ before, catalog }) => {
	const match = /(?:^|[\s(\[{"'>])(:((?:custom\/)?[a-zA-Z0-9_+-]+))$/.exec(before);
	if (!match) return null;
	return {
		kind: 'emoji', start: before.length - match[1].length,
		items: suggestEmotes(match[2], catalog).map(item => {
			const token = emoteToken(item);
			return {
				key: item.id, label: item.isCustom ? token : ':' + item.name + ':', insert: token + ' ',
				character: item.isCustom ? undefined : standardEmoji(item.name), emoji: item
			};
		})
	};
};

export const mentionProvider: SuggestionProvider = ({ before, mentions, hint }) => {
	if (!/(?:^|[\s(\[{"'>])[@#^]\S*$/.test(before)) return null;
	const { tokenStart, suggestions } = mentions();
	if (tokenStart < 0) return null;
	return {
		kind: 'mention', start: tokenStart,
		items: suggestions.map(mention => ({
			key: mention.key, label: mention.label, detail: mention.detail, hint: hint(mention),
			mention, insert: mention.value, again: mention.kind === 'reference_menu'
		}))
	};
};

interface StickerCandidate {
	item: Emoji;
	key: string;
	label: string;
}

const stickerIndexes = new WeakMap<readonly Emoji[], StickerCandidate[]>();
function stickerCandidates(catalog: readonly Emoji[]): StickerCandidate[] {
	const cached = stickerIndexes.get(catalog);
	if (cached) return cached;
	// A packaged sticker and a server sticker can share a name. Deduplicate
	// by the token the receiver will resolve, not by display label.
	const names = new Set<string>();
	const rows: StickerCandidate[] = [];
	function add(item: Emoji) {
		if (item.type !== 'sticker' || !item.name) return;
		const token = stickerToken(item);
		if (names.has(token)) return;
		names.add(token);
		rows.push({ item, key: item.name.toLowerCase(), label: item.displayName?.toLowerCase().replaceAll(' ', '_') ?? '' });
	}
	for (const item of bundledStickers) add(item);
	for (const item of catalog) add(item);
	stickerIndexes.set(catalog, rows);
	return rows;
}

// A sticker occupies its own message. A completion only fills the draft, so a
// single Enter never both accepts a suggestion and sends it.
export const chatExpressionProvider: SuggestionProvider = context => {
	const { before, catalog, atEnd } = context;
	const inline = emoteProvider(context);
	const match = /^:(sticker\/(?:custom\/)?)?([a-zA-Z0-9_+-]*)$/.exec(before);
	if (!atEnd || !match || (!match[1] && !match[2])) return inline;
	const explicit = Boolean(match[1]);
	const serverOnly = match[1] === 'sticker/custom/';
	const key = match[2].toLowerCase();
	const matches = ranked(stickerCandidates(catalog), row => {
		if (serverOnly && !row.item.isCustom && row.item.source !== 'custom') return Infinity;
		if (row.item.name === match[2]) return 0;
		if (row.key === key) return 1;
		if (row.key.startsWith(key)) return 2;
		if (!explicit) return Infinity;
		return 3 + matchRank(key, [row.label, row.key]);
	}, 8).map(row => row.item);
	if (!matches.length) return inline;
	const exact = (row: Completion) => row.label.toLowerCase() === ':' + key + ':';
	const items = inline?.items ?? [];
	const stickers = matches.map(item => {
		const token = serverOnly ? ':sticker/custom/' + item.name + ':' : stickerToken(item);
		return { key: token, label: token, emoji: item, detail: item.displayName || item.category, insert: token + ' ' };
	});
	const pinned = matches[0].name.toLowerCase() === key && !items.some(exact);
	return { kind: 'emoji', start: 0, items: (pinned ? [...stickers, ...items] : [...items, ...stickers]).slice(0, 12) };
};

/** A private chat has no search of its own, so "/search" is not offered there. */
const privateCommandProvider: SuggestionProvider = context => {
	const batch = commandProvider(context);
	return batch && { ...batch, items: batch.items.filter(({ key }) => key !== 'search') };
};

export const proseProviders = [emoteProvider, mentionProvider];
export const chatProviders = [commandProvider, chatExpressionProvider, mentionProvider];
export const privateChatProviders = [privateCommandProvider, chatExpressionProvider, mentionProvider];

export function complete(context: CompletionContext, providers: readonly SuggestionProvider[]): CompletionBatch | null {
	if (context.before.includes('`') || context.before.includes('~~~')) {
		if (scanShortcodes(context.before).inCode) return null;
	}
	for (const provide of providers) {
		const batch = provide(context);
		if (batch) return batch;
	}
	return null;
}

export function searchCompletions(before: string, authors: () => readonly string[]): CompletionBatch | null {
	const match = /(?:^|\s)((by|has):([^\s"]*)|b|by|h|ha|has)$/i.exec(before);
	if (!match) return null;
	const mode = match[2]?.toLowerCase();
	const query = (match[3] ?? match[1]).toLowerCase();
	const values = mode === 'has' ? ['image', 'video', 'file', 'link', 'gif']
		: mode === 'by' ? [...new Set(authors().filter(Boolean))] : ['by:', 'has:'];
	return {
		kind: 'search', start: before.length - match[1].length,
		items: ranked(values, value => matchRank(query, [value.toLowerCase()]), 8).map(value => {
			const label = mode ? mode + ':' + value : value;
			const argument = /[\s"\\]/.test(value) ? JSON.stringify(value) : value;
			return { key: label, label, insert: mode ? mode + ':' + argument + ' ' : value, again: !mode };
		})
	};
}
