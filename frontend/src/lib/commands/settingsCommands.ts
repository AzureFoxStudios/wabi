/**
 * The chat commands that open Settings or change one of them:
 *
 *   /settings [page]                  opens Settings
 *   /appearance [-look]               a theme, or a moving background no theme shares a name with
 *   /appearance -background <name>    only the moving background ("none" stops it)
 *   /font [13…22]                     the size of message text in pixels
 *   /ui size [-small … -xxbig]        everything: buttons, icons, spacing and text, by name or percentage
 *   /density -compact, /sound 40 …    the settings in quickSettings.ts
 *
 * This file only reads what was typed and lists the choices. settingsCommandRun.ts carries it out.
 * The composer asks here before anything is sent: nothing typed as one of these may leave the
 * device, a mistyped one included.
 */
import { MAX_INTERFACE_SCALE, MIN_INTERFACE_SCALE } from '$lib/accessibility';
import { ACCESSIBILITY_TEXT_SIZES, SETTINGS_PAGES, type SettingsTab } from '$lib/components/settings/settingsFrame';
import { themeCharacterWord, themePickerGroups } from '$lib/theme/themePicker';
import { THEMES } from '$lib/theme/themes';
import type { Command } from '$lib/commands';
import { get } from 'svelte/store';
import { _ } from '$lib/i18n';
import { QUICK_SETTINGS, QUICK_WORDS, quickSetting, type QuickChoice, type QuickVerb } from './quickSettings';

export type SettingsCommand =
	| { kind: 'open'; tab: SettingsTab | null }
	| { kind: 'theme'; id: string; name: string }
	| { kind: 'background'; id: string; name: string }
	| { kind: 'size'; scale: number; words: 'pixels' | 'percent' }
	| { kind: 'interface'; size: number }
	| { kind: 'quick'; verb: QuickVerb; value: string; choice: QuickChoice }
	| { kind: 'quick'; verb: QuickVerb; value: string; choice: null }
	| { kind: 'problem'; problem: 'page' | 'look' | 'background' | 'pixels' | 'size'; typed: string }
	| { kind: 'problem'; problem: 'quick'; typed: string; verb: QuickVerb };

type OwnVerb = 'settings' | 'appearance' | 'font' | 'ui';
type Verb = OwnVerb | QuickVerb;

/** Message text at 100% (`--w-t-chat` in typography.css). */
export const CHAT_TEXT_PX = 15;
export const MIN_FONT_PX = Math.ceil(CHAT_TEXT_PX * MIN_INTERFACE_SCALE);
export const MAX_FONT_PX = Math.floor(CHAT_TEXT_PX * MAX_INTERFACE_SCALE);

/** The moving backgrounds in effects/built-in, named here so that listing them does not download them. */
export const BACKGROUNDS: ReadonlyArray<{ id: string; name: string }> = [
	{ id: 'constellations', name: 'Constellations' },
	{ id: 'synapse', name: 'Synapse' },
	{ id: 'stars', name: 'Stars' },
	{ id: 'sakura', name: 'Sakura' },
	{ id: 'embers', name: 'Embers' },
	{ id: 'fireflies', name: 'Fireflies' },
	{ id: 'cyberpunk-grid', name: 'Cyberpunk Grid' },
	{ id: 'storm', name: 'Storm' },
	{ id: 'joker', name: 'Joker' },
	{ id: 'spire', name: 'The Spire' },
	{ id: 'warp', name: 'Warp Speed' },
	{ id: 'matrix', name: 'Matrix' },
	{ id: 'longcat', name: 'Longcat' },
	{ id: 'shimmer', name: 'Shimmer' },
	{ id: 'bubbles', name: 'Bubbles' },
	{ id: 'dust', name: 'Film dust' },
	{ id: 'lanterns', name: 'Lanterns' },
	{ id: 'fireworks', name: 'Fireworks' }
];
const NO_BACKGROUND = { id: 'none', name: 'None' };

const [small, normal, big, xbig, xxbig] = ACCESSIBILITY_TEXT_SIZES;
const SIZES = { small, normal, big, xbig, xxbig };
const SIZE_WORDS: Record<string, number> = {
	...SIZES,
	default: normal, reset: normal, medium: normal,
	large: big, xlarge: xbig, xl: xbig, xxlarge: xxbig, xxl: xxbig
};

/** Common misspellings of "appearance" count as it: in a direct message they would be sent as text. */
const VERBS: Record<string, Verb> = {
	settings: 'settings', appearance: 'appearance', appearence: 'appearance', apperance: 'appearance', theme: 'appearance', font: 'font', ui: 'ui',
	...Object.fromEntries((Object.keys(QUICK_SETTINGS) as QuickVerb[]).flatMap((verb) => [verb, ...(quickSetting(verb).also ?? [])].map((word) => [word, verb]))),
	...Object.fromEntries(Object.entries(QUICK_WORDS).map(([word, { verb }]) => [word, verb]))
};
/** "/font16" counts too. "/settings/page" and "/fonts" are something else. */
const TYPED = new RegExp(`^\\s*/(?:(${Object.keys(VERBS).join('|')})(?![\\p{L}\\p{N}_/])|(font|sound|ringtone)(?=\\d))([^]*)$`, 'iu');

/** "The Spire", "-the-spire" and "THESPIRE" are one name. */
const plain = (text: string) => text.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const slug = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-');

interface Named { id: string; name: string }
const themes = themePickerGroups(THEMES).flatMap((group) => group.themes);
const named = <T extends Named>(list: readonly T[], typed: string): T | undefined =>
	list.find((item) => plain(item.name) === typed) ?? list.find((item) => plain(item.id) === typed);
/** Backgrounds that need no "-background" in front, because no theme goes by that name. */
const ownBackgrounds = BACKGROUNDS.filter((item) => !named(themes, plain(item.name)) && !named(themes, plain(item.id)));
/** The desktop app's page exists only there. Settings itself turns away whoever may not open Admin or My AI. */
const pages = Object.values(SETTINGS_PAGES).filter((page) => !page.desktopOnly);

function split(input: string): { verb: Verb; typed: string; word: string } | null {
	const match = TYPED.exec(input);
	const word = match ? (match[1] ?? match[2]).toLowerCase() : '';
	return match ? { verb: VERBS[word], typed: match[3], word } : null;
}

const isQuick = (verb: Verb): verb is QuickVerb => Object.hasOwn(QUICK_SETTINGS, verb);

function readQuick(verb: QuickVerb, typed: string): SettingsCommand {
	const setting = quickSetting(verb);
	const word = plain(typed);
	if (!word) return { kind: 'open', tab: setting.page };
	const choice = setting.choices().find((item) => [item.name, ...(item.also ?? [])].some((name) => plain(name) === word));
	if (choice) return { kind: 'quick', verb, value: choice.value, choice };
	if (setting.volume) {
		const amount = word === 'off' ? 0 : /^\d{1,3}\s*%?$/.test(typed) ? parseInt(typed, 10) : NaN;
		if (amount <= 100) return { kind: 'quick', verb, value: String(amount), choice: null };
	}
	return { kind: 'problem', problem: 'quick', typed, verb };
}

/** What follows "-background", or null when that word is not there yet. */
function afterBackground(typed: string): string | null {
	const match = /^[\s-]*background(?![\p{L}\p{N}])([^]*)$/iu.exec(typed);
	return match ? plain(match[1]) : null;
}

export const isSettingsCommand = (input: string): boolean => split(input) !== null;

/** What a typed line asks for; null when it is not one of these commands. */
export function readSettingsCommand(input: string): SettingsCommand | null {
	const read = split(input);
	if (!read) return null;
	const typed = read.typed.trim().replace(/^-+\s*/, '');
	const word = plain(typed);

	// "/mute" says it all; "/mute sam" is about somebody else, so it does not touch this microphone.
	const said = QUICK_WORDS[read.word];
	if (said) return word ? { kind: 'problem', problem: 'quick', typed, verb: said.verb } : readQuick(said.verb, said.value);
	if (isQuick(read.verb)) return readQuick(read.verb, typed);

	if (read.verb === 'settings') {
		if (!word) return { kind: 'open', tab: null };
		const page = pages.find((item) => plain(item.id) === word || plain(item.label) === word);
		return page ? { kind: 'open', tab: page.id } : { kind: 'problem', problem: 'page', typed };
	}

	if (read.verb === 'appearance') {
		const wanted = afterBackground(read.typed);
		if (!word || wanted === '') return { kind: 'open', tab: 'appearance' };
		if (wanted !== null) {
			const found = wanted === 'off' ? NO_BACKGROUND : named([...BACKGROUNDS, NO_BACKGROUND], wanted);
			return found ? { kind: 'background', ...found } : { kind: 'problem', problem: 'background', typed: typed.replace(/^background[\s-]*/i, '') };
		}
		const theme = named(themes, word);
		if (theme) return { kind: 'theme', id: theme.id, name: theme.name };
		const background = named(ownBackgrounds, word);
		return background ? { kind: 'background', ...background } : { kind: 'problem', problem: 'look', typed };
	}

	const pixels = read.verb === 'font';
	const words = pixels ? 'pixels' : 'percent';
	// "/ui size -xbig" and "/ui -xbig" are the same request.
	const size = (pixels ? typed : typed.replace(/^size(?!\p{L})[\s-]*/iu, '')).toLowerCase().replace(/\s+/g, '');
	if (!size) return { kind: 'open', tab: 'appearance' };
	const byName = SIZE_WORDS[plain(size)];
	const sized = (scale: number): SettingsCommand => (pixels ? { kind: 'size', scale, words } : { kind: 'interface', size: scale });
	if (byName) return sized(byName);
	const number = /^(\d+(?:[.,]\d+)?)(px|%)?$/.exec(size);
	const amount = number ? Number(number[1].replace(',', '.')) : NaN;
	const scale = number && (number[2] ? number[2] === 'px' : pixels) ? amount / CHAT_TEXT_PX : amount / 100;
	return scale >= MIN_INTERFACE_SCALE && scale <= MAX_INTERFACE_SCALE
		? sized(scale)
		: { kind: 'problem', problem: words === 'pixels' ? 'pixels' : 'size', typed };
}

/**
 * Enter runs the line as typed when it already says something complete. A size is always taken as
 * typed, so "/font 1" is answered with the range and never becomes the first size in the list.
 */
export function settingsCommandIsComplete(input: string): boolean {
	const command = readSettingsCommand(input);
	return command !== null && (command.kind !== 'problem' || (/\d/.test(command.typed) && (command.problem === 'pixels' || command.problem === 'size' || (command.problem === 'quick' && Boolean(quickSetting(command.verb).volume)))));
}

/** The choices for the part after the command's name; null when that part has not been started. */
export function settingsCommandChoices(input: string): Command[] | null {
	const read = split(input);
	if (!read || !read.typed) return null;
	const word = plain(read.typed);
	const starts = (...names: string[]) => names.some((name) => plain(name).startsWith(word) || name.split(/[\s&-]+/).some((part) => plain(part).startsWith(word)));
	const row = (choice: string, description: string, before: string = read.verb): Command => ({ name: `${before} ${choice}`, usage: '', description, choice, runs: true });

	if (QUICK_WORDS[read.word]) return [];
	if (isQuick(read.verb)) {
		const setting = quickSetting(read.verb);
		const t = get(_);
		return [
			...setting.choices()
				.filter((item) => starts(item.name) || (word && (item.also ?? []).some((name) => plain(name).startsWith(word))))
				.map((item) => row(`-${item.name}`, `${t(setting.label)} · ${item.text ?? t(item.label ?? '')}`)),
			...(setting.volume ? [0, 25, 50, 75, 100] : [])
				.filter((amount) => String(amount).startsWith(word))
				.map((amount) => row(String(amount), `${t(setting.volume?.label ?? '')} · ${amount}%`))
		];
	}

	if (read.verb === 'settings') return pages.filter((page) => !page.adminOnly && !page.keeperOnly && starts(page.id, page.label)).map((page) => row(slug(page.id), page.label));

	if (read.verb === 'appearance') {
		const wanted = afterBackground(read.typed);
		if (wanted !== null) {
			return [NO_BACKGROUND, ...BACKGROUNDS]
				.filter((item) => plain(item.name).startsWith(wanted) || plain(item.id).startsWith(wanted))
				.map((item) => row(slug(item.name), item === NO_BACKGROUND ? 'No moving background' : 'Moving background', 'appearance -background'));
		}
		return [
			...themes.filter((theme) => starts(theme.id, theme.name)).map((theme) => row(`-${slug(theme.name)}`, ['Theme', themeCharacterWord(theme)].filter(Boolean).join(' · '))),
			...ownBackgrounds.filter((item) => starts(item.id, item.name)).map((item) => row(`-${slug(item.name)}`, 'Moving background')),
			...(starts('background') ? [{ ...row('-background', 'Only the moving background, by name'), runs: false }] : [])
		];
	}

	if (read.verb === 'font') {
		return [13, 14, 15, 16, 18, 20, 22].filter((px) => String(px).startsWith(word)).map((px) => row(String(px), px === CHAT_TEXT_PX ? 'Text size · normal' : 'Text size'));
	}

	const size = 'size'.startsWith(word) ? '' : word.replace(/^size/, '');
	return Object.entries(SIZES)
		.filter(([name]) => name.startsWith(size))
		.map(([name, scale]) => row(`-${name}`, `Everything at ${Math.round(scale * 100)}%`, 'ui size'));
}
