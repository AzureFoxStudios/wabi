import { browser } from '$app/environment';
import { init, locale, addMessages, _ } from 'svelte-i18n';
import { derived, writable } from 'svelte/store';
import enLight from './light/en';
import { BASE_LOCALE, getLanguagePack, listLanguagePacks } from './packs';

export { registerLanguagePack } from './packs';
export type { LanguagePack } from './packs';

const LOCALE_STORAGE_KEY = 'wabi_locale';

export type LocaleCode = string;

/** English first, then every registered pack. Read at call time so addon packs appear. */
export function getAvailableLocales(): { code: string; label: string }[] {
	return [{ code: BASE_LOCALE, label: 'English' }, ...listLanguagePacks().map(({ code, label }) => ({ code, label }))];
}

/** Snapshot kept for existing call sites; prefer getAvailableLocales() in new code. */
export const availableLocales = getAvailableLocales();

let initialized = false;
let switchGeneration = 0;
/** Set once the app behind the sign-in page, or a page of its own, is wanted. */
let wantsAll = false;
/** An invitation, which says little: the words of the sign-in page are not wanted yet. */
let light = false;
let chosen: string | null = null;
const whole = new Map<string, Promise<void>>();

const appLocaleStore = writable<string>(BASE_LOCALE);

function normalizeLocale(input: string | null | undefined): string {
	return input && getLanguagePack(input) ? input : BASE_LOCALE;
}

function getInitialLocale(): string {
	if (!browser) return BASE_LOCALE;
	return localStorage.getItem(LOCALE_STORAGE_KEY) ?? BASE_LOCALE;
}

export function initI18n(forInvitation = false): void {
	if (initialized) return;
	initialized = true;
	light = forInvitation;
	addMessages(BASE_LOCALE, enLight);
	// English renders immediately; a stored language replaces it as soon as its pack arrives.
	init({ fallbackLocale: BASE_LOCALE, initialLocale: BASE_LOCALE });
	appLocaleStore.set(BASE_LOCALE);
	void setAppLocale(getInitialLocale());

	if (browser) {
		appLocaleStore.subscribe((value) => {
			// Lets Translator Assist's "same as Wabi" target follow the language live.
			window.dispatchEvent(new CustomEvent('wabi:locale-changed', { detail: normalizeLocale(value) }));
			rememberNativeLanguage(normalizeLocale(value));
		});
	}
}

/**
 * The desktop app's own windows (the folder picker) follow the desktop's language list, which
 * can put another language ahead of English. Tell the app which language Wabi uses; it applies
 * it to those windows from the next launch. Websites have no such windows.
 */
function rememberNativeLanguage(code: string): void {
	if (!('__TAURI_INTERNALS__' in window)) return;
	void import('@tauri-apps/api/core')
		.then(({ invoke }) => invoke('set_native_language', { code }))
		.catch(() => { /* an older desktop build without the command: nothing to remember */ });
}

/** The layout of every page but an invitation brings these in English (door/en.ts). The language in use follows. */
export function addDoorWords(english: Parameters<typeof addMessages>[1]): void {
	addMessages(BASE_LOCALE, english);
	if (!light) return;
	light = false;
	if (!wantsAll && chosen && chosen !== BASE_LOCALE) void setAppLocale(chosen);
}

/** The whole text of one language, once. A failed download is forgotten, so asking again tries again. */
function loadWhole(code: string, load: () => Promise<Parameters<typeof addMessages>[1]>): Promise<void> {
	let loading = whole.get(code);
	if (!loading) {
		loading = load().then((messages) => addMessages(code, messages));
		loading.catch(() => whole.delete(code));
		whole.set(code, loading);
	}
	return loading;
}

const loadWholeEnglish = () => loadWhole(BASE_LOCALE, async () => (await import('./locales/en.json')).default);

/**
 * Everything the app says, in the language in use. The sign-in page starts with its own few parts
 * (door/sections.ts), so whatever shows more than that page waits for this first.
 */
export async function loadAllMessages(): Promise<void> {
	wantsAll = true;
	const pack = getLanguagePack(chosen ?? getInitialLocale());
	if (!pack) return loadWholeEnglish();
	const english = loadWholeEnglish();
	try {
		await loadWhole(pack.code, pack.load);
	} catch (error) {
		// As before: a language that cannot be fetched leaves English.
		console.warn(`[i18n] could not load language pack "${pack.code}"`, error);
		return english;
	}
	// Complete packs never fall back to English, so nobody waits for it; it is there for later.
	if (pack.complete) void english.catch(() => {});
	else await english;
}

/** Only a language that is here is kept. English that stands in for one that could not be loaded is no choice. */
function keepChoice(code: string): void {
	if (!browser) return;
	try {
		localStorage.setItem(LOCALE_STORAGE_KEY, code);
	} catch {
		/* storage unavailable: the choice just won't persist */
	}
}

function applyDocumentLanguage(code: string, script: string): void {
	if (!browser) return;
	document.documentElement.lang = code;
	document.documentElement.setAttribute('data-script', script);
}

/**
 * Switch language. Downloads the pack and its fonts first, so the UI never flashes
 * untranslated keys or the wrong typeface. An unknown or failing pack falls back to English.
 */
export async function setAppLocale(nextLocale: string): Promise<void> {
	const generation = ++switchGeneration;
	chosen = normalizeLocale(nextLocale);
	const pack = getLanguagePack(nextLocale);
	if (!pack) {
		// A stored language whose pack is not here (yet) stays stored.
		if (nextLocale === BASE_LOCALE) keepChoice(BASE_LOCALE);
		locale.set(BASE_LOCALE);
		appLocaleStore.set(BASE_LOCALE);
		applyDocumentLanguage(BASE_LOCALE, 'latin');
		return;
	}
	try {
		const part = (light && pack.loadLight) || pack.loadDoor;
		const messages = wantsAll || !part ? loadWhole(pack.code, pack.load) : part().then((words) => addMessages(pack.code, words));
		await Promise.all([messages, pack.loadFonts?.()]);
		if (generation !== switchGeneration) return; // a newer choice won
		keepChoice(pack.code);
		locale.set(pack.code);
		appLocaleStore.set(pack.code);
		applyDocumentLanguage(pack.code, pack.script);
	} catch (error) {
		console.warn(`[i18n] could not load language pack "${nextLocale}"`, error);
		if (generation !== switchGeneration) return;
		chosen = BASE_LOCALE;
		locale.set(BASE_LOCALE);
		appLocaleStore.set(BASE_LOCALE);
		applyDocumentLanguage(BASE_LOCALE, 'latin');
	}
}

export const currentLocale = derived(appLocaleStore, (value) => value);

/**
 * How dates and times are written: in the language of Wabi, and the way this device's region writes that
 * language if it has one (30 Dec, 14:05 for a British browser, Dec 30, 2:05 PM for an American one).
 */
export const dateLocale = derived(appLocaleStore, (code) => dateLocaleFor(code, browser ? navigator.languages : []));

export function dateLocaleFor(code: string, device: readonly string[]): string {
	return device.find((tag) => tag === code || tag.startsWith(`${code}-`)) ?? code;
}
export { _ };
