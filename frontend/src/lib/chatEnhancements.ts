import { browser } from '$app/environment';
import { get, writable } from 'svelte/store';

export interface ChatAliasEntry {
	id: string;
	trigger: string;
	replacement: string;
	enabled: boolean;
}

export type ChatFilterMode = 'censor' | 'hide';

export interface ChatFilterSettings {
	enabled: boolean;
	mode: ChatFilterMode;
	terms: string[];
	replacement: string;
	applyToIncoming: boolean;
	applyToOutgoing: boolean;
}

export interface CustomQuoteSettings {
	template: string;
}

export interface CustomQuotePayload {
	user: string;
	text: string;
	timestamp: number;
	channel?: string;
	messageId?: string;
}

/** A part of a message that the filter covered: where it stood, and how long what stands there now is. */
export interface FilteredPiece { from: number; to: number; now: number }

export interface ChatFilterResult {
	hidden: boolean;
	text: string;
	matchedTerms: string[];
	/** What was covered, in order. */
	pieces: FilteredPiece[];
}

const CHAT_ALIASES_KEY = 'wabi.chatEnhancements.aliases';
const CHAT_FILTER_KEY = 'wabi.chatEnhancements.filter';
const CUSTOM_QUOTE_KEY = 'wabi.chatEnhancements.quote';

const FILTER_DOTS = '•••';
/** The default until December 2026, stored on every device. Alone on a line it draws a rule through the chat. */
const FILTER_STARS = '***';

const DEFAULT_CHAT_FILTER: ChatFilterSettings = {
	enabled: false,
	mode: 'censor',
	terms: [],
	replacement: FILTER_DOTS,
	applyToIncoming: true,
	applyToOutgoing: true
};

const DEFAULT_CUSTOM_QUOTE_TEMPLATE = '> {text}\n- {user} ({timestamp})';

const DEFAULT_CUSTOM_QUOTE_SETTINGS: CustomQuoteSettings = {
	template: DEFAULT_CUSTOM_QUOTE_TEMPLATE
};

function safeReadJson<T>(key: string, fallback: T): T {
	if (!browser) return fallback;
	try {
		const raw = localStorage.getItem(key);
		if (!raw) return fallback;
		const parsed = JSON.parse(raw) as T;
		return parsed ?? fallback;
	} catch {
		return fallback;
	}
}

function safeWriteJson<T>(key: string, value: T): void {
	if (!browser) return;
	try {
		localStorage.setItem(key, JSON.stringify(value));
	} catch {
		// best effort persistence
	}
}

function normalizeTerms(input: string[]): string[] {
	return input
		.map((term) => term.trim().toLowerCase())
		.filter(Boolean)
		.filter((term, index, all) => all.indexOf(term) === index);
}

function sanitizeAliases(input: ChatAliasEntry[]): ChatAliasEntry[] {
	return input
		.map((entry) => ({
			id: entry.id || `alias-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
			trigger: normalizeAliasTrigger(entry.trigger),
			replacement: (entry.replacement || '').trim(),
			enabled: entry.enabled !== false
		}))
		.filter((entry) => Boolean(entry.trigger && entry.replacement));
}

function sanitizeFilter(input: ChatFilterSettings): ChatFilterSettings {
	const replacement = (input.replacement || '').trim();
	return {
		enabled: input.enabled === true,
		mode: input.mode === 'hide' ? 'hide' : 'censor',
		terms: normalizeTerms(Array.isArray(input.terms) ? input.terms : []),
		replacement: !replacement || replacement === FILTER_STARS ? FILTER_DOTS : replacement,
		applyToIncoming: input.applyToIncoming !== false,
		applyToOutgoing: input.applyToOutgoing !== false
	};
}

function sanitizeQuoteSettings(input: CustomQuoteSettings): CustomQuoteSettings {
	return {
		template: (input.template || '').trim() || DEFAULT_CUSTOM_QUOTE_TEMPLATE
	};
}

function loadAliases(): ChatAliasEntry[] {
	const parsed = safeReadJson<ChatAliasEntry[]>(CHAT_ALIASES_KEY, []);
	return sanitizeAliases(Array.isArray(parsed) ? parsed : []);
}

function loadFilterSettings(): ChatFilterSettings {
	const parsed = safeReadJson<ChatFilterSettings>(CHAT_FILTER_KEY, DEFAULT_CHAT_FILTER);
	return sanitizeFilter(parsed || DEFAULT_CHAT_FILTER);
}

function loadQuoteSettings(): CustomQuoteSettings {
	const parsed = safeReadJson<CustomQuoteSettings>(CUSTOM_QUOTE_KEY, DEFAULT_CUSTOM_QUOTE_SETTINGS);
	return sanitizeQuoteSettings(parsed || DEFAULT_CUSTOM_QUOTE_SETTINGS);
}

export const chatAliasesStore = writable<ChatAliasEntry[]>(loadAliases());
export const chatFilterStore = writable<ChatFilterSettings>(loadFilterSettings());
export const customQuoteSettingsStore = writable<CustomQuoteSettings>(loadQuoteSettings());

if (browser) {
	chatAliasesStore.subscribe((aliases) => {
		safeWriteJson(CHAT_ALIASES_KEY, sanitizeAliases(aliases));
	});
	chatFilterStore.subscribe((settings) => {
		safeWriteJson(CHAT_FILTER_KEY, sanitizeFilter(settings));
	});
	customQuoteSettingsStore.subscribe((settings) => {
		safeWriteJson(CUSTOM_QUOTE_KEY, sanitizeQuoteSettings(settings));
	});
}

export function normalizeAliasTrigger(trigger: string): string {
	const trimmed = trigger.trim().toLowerCase();
	if (!trimmed) return '';
	return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

export function setChatAliases(aliases: ChatAliasEntry[]): void {
	chatAliasesStore.set(sanitizeAliases(aliases));
}

export function addChatAlias(trigger: string, replacement: string): void {
	const normalizedTrigger = normalizeAliasTrigger(trigger);
	const normalizedReplacement = replacement.trim();
	if (!normalizedTrigger || !normalizedReplacement) return;

	chatAliasesStore.update((current) => {
		const withoutDuplicate = current.filter(
			(entry) => normalizeAliasTrigger(entry.trigger) !== normalizedTrigger
		);
		return [
			...withoutDuplicate,
			{
				id: `alias-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
				trigger: normalizedTrigger,
				replacement: normalizedReplacement,
				enabled: true
			}
		];
	});
}

export function updateChatAlias(
	id: string,
	updates: Partial<Pick<ChatAliasEntry, 'trigger' | 'replacement' | 'enabled'>>
): void {
	chatAliasesStore.update((current) =>
		current.map((entry) => {
			if (entry.id !== id) return entry;
			return {
				...entry,
				trigger:
					typeof updates.trigger === 'string'
						? normalizeAliasTrigger(updates.trigger)
						: entry.trigger,
				replacement:
					typeof updates.replacement === 'string'
						? updates.replacement.trim()
						: entry.replacement,
				enabled:
					typeof updates.enabled === 'boolean'
						? updates.enabled
						: entry.enabled
			};
		})
	);
}

export function removeChatAlias(id: string): void {
	chatAliasesStore.update((current) => current.filter((entry) => entry.id !== id));
}

/** The shortcut a line begins with, if it is one of the person's own and switched on, and the words after it. */
function aliasOf(input: string, aliases: ChatAliasEntry[]): { replacement: string; args: string } | null {
	const line = input.trim();
	const after = (trigger: string) => line.slice(trigger.length);
	const [found] = aliases
		.filter(({ enabled, trigger, replacement }) =>
			enabled && replacement && line.slice(0, trigger.length).toLowerCase() === trigger && /^(\s|$)/.test(after(trigger)))
		.sort((a, b) => b.trigger.length - a.trigger.length);
	return found ? { replacement: found.replacement, args: after(found.trigger).trim() } : null;
}

/** Whether the line is one of the person's own shortcuts, with nothing after it. */
export const isLoneAlias = (input: string, aliases: ChatAliasEntry[] = get(chatAliasesStore)): boolean => aliasOf(input, aliases)?.args === '';

/** The line with the person's own shortcut filled in; any other line as it is. */
export function expandInputWithChatAlias(input: string, aliases: ChatAliasEntry[] = get(chatAliasesStore)): string {
	const found = aliasOf(input, aliases);
	if (!found) return input;
	const { replacement, args } = found;
	// The words go in through a function, or "$&" in them would be read as a pattern.
	const text = /\{args\}/i.test(replacement) ? replacement.replace(/\{args\}/gi, () => args) : `${replacement} ${args}`;
	return text.trim();
}

export function setChatFilterSettings(next: Partial<ChatFilterSettings>): void {
	chatFilterStore.update((current) => sanitizeFilter({ ...current, ...next }));
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Code, links, names, rooms and emoji: cut a word out of one of these and it leads nowhere, or says something else. */
const WHOLE = /```[^]*?```|`[^`\n]+`|\b(?:https?:\/\/|www\.)\S+|:[\w+-]+:|[@#^][\p{L}\p{M}\p{N}_.-]+/giu;

/** The pieces of a message that stay whole. In "mira@example.org" no name begins, as the page reads it (markdown.ts). */
const wholePieces = (text: string) => [...text.matchAll(WHOLE)]
	.filter(({ 0: piece, index }) => !/^[@#^]/.test(piece) || /^[\s(*|]?$/.test(text.slice(index - 1, index)))
	.map(({ 0: piece, index }) => ({ from: index, to: index + piece.length, isCode: piece.startsWith('`') }));

/**
 * A blocked word stays readable inside a piece that would break without it. "@kai", ":rumor:", "bad.example"
 * or an address, blocked as such, covers itself and every piece it touches; in code it covers only itself.
 */
function coveredOutgoing(text: string, terms: string[]): { from: number; to: number }[] {
	const pieces = wholePieces(text);
	const covers = terms.flatMap((term) => [...text.matchAll(new RegExp(escapeRegExp(term), 'gi'))].flatMap(({ 0: found, index }) => {
		const own = { from: index, to: index + found.length };
		const touched = pieces.filter((piece) => piece.from < own.to && own.from < piece.to);
		if (!/[^\p{L}\p{M}\p{N}\s]/u.test(found) && touched.some((piece) => piece.from <= own.from && own.to <= piece.to)) return [];
		const all = [own, ...touched.filter((piece) => !piece.isCode)];
		return [{ from: Math.min(...all.map(({ from }) => from)), to: Math.max(...all.map(({ to }) => to)) }];
	})).sort((a, b) => a.from - b.from);
	const joined: { from: number; to: number }[] = [];
	for (const { from, to } of covers) {
		const last = joined[joined.length - 1];
		if (last && from < last.to) last.to = Math.max(last.to, to);
		else joined.push({ from, to });
	}
	return joined;
}

/** What somebody else wrote: a word you blocked is covered wherever it stands, or "#word" would get past you. */
const coveredIncoming = (text: string, terms: string[]): { from: number; to: number }[] =>
	[...text.matchAll(new RegExp([...terms].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|'), 'gi'))].map(({ 0: found, index }) => ({ from: index, to: index + found.length }));

/** What was picked in a message, a name, a room, a page, as it stands in the words that the filter left: a covered one is none any more. */
export function pickedAfter<Picked extends { start: number; end: number }>(picked: readonly Picked[], pieces: readonly FilteredPiece[]): Picked[] {
	return picked.filter(({ start, end }) => !pieces.some(({ from, to }) => from < end && start < to)).map((one) => {
		const moved = pieces.reduce((sum, { from, to, now }) => (to <= one.start ? sum + now - (to - from) : sum), 0);
		return moved ? { ...one, start: one.start + moved, end: one.end + moved } : one;
	});
}

export function applyChatFilter(
	text: string,
	direction: 'incoming' | 'outgoing',
	settings: ChatFilterSettings = get(chatFilterStore)
): ChatFilterResult {
	const untouched: ChatFilterResult = { hidden: false, text, matchedTerms: [], pieces: [] };
	if (!settings.enabled || !(direction === 'incoming' ? settings.applyToIncoming : settings.applyToOutgoing)) return untouched;

	const lowerText = text.toLowerCase();
	const matchedTerms = settings.terms.filter((term) => lowerText.includes(term));
	if (matchedTerms.length === 0) return untouched;
	if (settings.mode === 'hide') return { hidden: true, text: '', matchedTerms, pieces: [] };

	const pieces = (direction === 'outgoing' ? coveredOutgoing : coveredIncoming)(text, matchedTerms)
		.map((one) => ({ ...one, now: settings.replacement.length }));
	let covered = '', at = 0;
	for (const { from, to } of pieces) { covered += text.slice(at, from) + settings.replacement; at = to; }
	return { hidden: false, text: covered + text.slice(at), matchedTerms, pieces };
}

export function setCustomQuoteTemplate(template: string): void {
	customQuoteSettingsStore.set(
		sanitizeQuoteSettings({
			template
		})
	);
}

export function resetCustomQuoteTemplate(): void {
	customQuoteSettingsStore.set({ ...DEFAULT_CUSTOM_QUOTE_SETTINGS });
}

export function formatCustomQuote(
	payload: CustomQuotePayload,
	settings: CustomQuoteSettings = get(customQuoteSettingsStore)
): string {
	const template = settings.template?.trim() || DEFAULT_CUSTOM_QUOTE_TEMPLATE;
	const replacements: Record<string, string> = {
		user: payload.user || 'Unknown',
		text: payload.text || '[empty]',
		timestamp: new Date(payload.timestamp).toLocaleString(),
		channel: payload.channel || '',
		message_id: payload.messageId || ''
	};

	return template.replace(/\{(user|text|timestamp|channel|message_id)\}/gi, (match, key) => {
		const normalizedKey = String(key).toLowerCase();
		return replacements[normalizedKey] ?? match;
	});
}

