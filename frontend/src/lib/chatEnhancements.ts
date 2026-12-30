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

export interface ChatFilterResult {
	hidden: boolean;
	text: string;
	matchedTerms: string[];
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
const WHOLE = /```[^]*?(?:```|$)|`[^`\n]+`|\b(?:https?:\/\/|www\.)\S+|:[\w+-]+:|[@#^][\p{L}\p{N}_.-]+/giu;

function coverTerms(text: string, terms: string[], replacement: string): string {
	const any = new RegExp([...terms].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|'), 'gi');
	const cover = (words: string) => words.replace(any, () => replacement);
	let covered = '';
	let at = 0;
	for (const { 0: piece, index } of text.matchAll(WHOLE)) {
		// "@kai", ":rumor:" or "bad.example" blocked as such covers all of it.
		const blocked = !piece.startsWith('`') && terms.some((term) => /[^\p{L}\p{N}\s]/u.test(term) && piece.toLowerCase().includes(term));
		covered += cover(text.slice(at, index)) + (blocked ? replacement : piece);
		at = index + piece.length;
	}
	return covered + cover(text.slice(at));
}

export function applyChatFilter(
	text: string,
	direction: 'incoming' | 'outgoing',
	settings: ChatFilterSettings = get(chatFilterStore)
): ChatFilterResult {
	if (!settings.enabled) {
		return {
			hidden: false,
			text,
			matchedTerms: []
		};
	}

	if (direction === 'incoming' && !settings.applyToIncoming) {
		return {
			hidden: false,
			text,
			matchedTerms: []
		};
	}

	if (direction === 'outgoing' && !settings.applyToOutgoing) {
		return {
			hidden: false,
			text,
			matchedTerms: []
		};
	}

	const lowerText = text.toLowerCase();
	const matchedTerms = settings.terms.filter((term) => lowerText.includes(term));
	if (matchedTerms.length === 0) {
		return {
			hidden: false,
			text,
			matchedTerms: []
		};
	}

	if (settings.mode === 'hide') {
		return {
			hidden: true,
			text: '',
			matchedTerms
		};
	}

	return {
		hidden: false,
		text: coverTerms(text, matchedTerms, settings.replacement),
		matchedTerms
	};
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

