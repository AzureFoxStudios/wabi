import { browser } from '$app/environment';
import { init, locale, addMessages, _ } from 'svelte-i18n';
import { derived, writable } from 'svelte/store';
import enLight from './light/en';
import { type LanguagePack, BASE_LOCALE, getLanguagePack, listLanguagePacks } from './packs';
import { pauseOrOnline, withRetries } from '$lib/withRetries';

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
/** The language on the screen. It stays there until all of the chosen one is here. */
let shown: string = BASE_LOCALE;
/** Each part of a language that is here or on its way, like `en app`. */
const parts = new Map<string, Promise<void>>();
const here = new Set<string>();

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

/** One part of a language, once. A failed download is forgotten, so asking again tries again. */
function loadPart(code: string, part: 'door' | 'app' | 'later', load: () => Promise<Parameters<typeof addMessages>[1]>): Promise<void> {
	const name = `${code} ${part}`;
	let loading = parts.get(name);
	if (!loading) {
		loading = load().then((messages) => { addMessages(code, messages); here.add(name); });
		loading.catch(() => parts.delete(name));
		parts.set(name, loading);
	}
	return loading;
}

const ENGLISH = { app: async () => (await import('./app/en')).default, later: async () => (await import('./later/en')).default };
/** The app's part leaves out what the sign-in page brought, and a page of its own may not have that in this language. */
const loadPack = async (pack: LanguagePack, part: 'app' | 'later'): Promise<void> => {
	const { load, loadDoor, loadLater } = pack;
	if (part === 'app') await Promise.all([loadPart(pack.code, 'app', load), loadLater && loadDoor && loadPart(pack.code, 'door', loadDoor)]);
	else if (loadLater) await loadPart(pack.code, 'later', loadLater);
};

/**
 * Everything Wabi says, in the language in use. For a page of its own, which opens without the app. Each part
 * is there as soon as its own files are: one that got lost keeps no other from the screen, and is told only when
 * the other is through, so that the page doesn't open while words are still arriving.
 */
export async function loadAllMessages(): Promise<void> {
	const first = async () => { await script()?.__wabiFetchText?.(); await loadMessages('app'); };
	const lost = (await Promise.allSettled([first(), laterOf(inUse())])).find((part) => part.status === 'rejected');
	if (lost) throw lost.reason;
}
/** What src/app.html offers. Nothing in a test without a page. */
const script = () => (typeof window === 'undefined' ? undefined : window);
const inUse = () => normalizeLocale(chosen ?? getInitialLocale());

/**
 * What the app says when it opens, in the language in use. The sign-in page starts with its own few parts
 * (door/sections.ts), so whatever shows more than that page waits for this first. Most of a language file is
 * about screens nobody opens in the first minute: see `loadLaterMessages`.
 */
export const loadAppMessages = (): Promise<void> => loadMessages('app');

/**
 * The other words, once the first messages have had the line to themselves. Nobody has to wait for this: a
 * screen that says them asks for them by itself (`withLaterWords`), now or when they got lost here.
 */
export function loadLaterMessages(): void {
	void laterWords().catch(() => {});
}

/** For each language: its other words, on their way or here. */
const later = new Map<string, Promise<void>>();
function laterOf(code: string): Promise<void> {
	let words = later.get(code);
	if (!words) {
		words = withRetries(async () => { await script()?.__wabiFetchLaterText?.(code); await loadMessages('later', code); })
			.catch((cause) => {
				later.delete(code); // whoever opens the next screen asks again
				// English stands in, as it does for a whole language that got lost: it may be on the device already.
				if (code !== BASE_LOCALE) return laterOf(BASE_LOCALE);
				// Said like a lost file of the screen itself, so that whoever opens one tells it the same way (failedScreenLoad.ts).
				throw new Error('error loading dynamically imported module: its words', { cause });
			});
		words.catch(() => {});
		later.set(code, words);
	}
	return words;
}
/** In the language on the screen, and in the one that is about to take its place. */
const laterWords = () => Promise.all([...new Set([shown, inUse()])].map(laterOf));

/** After the words got lost for good. Two and a half minutes together, sooner when the connection is back. */
const AGAIN_AFTER_MS = [5000, 10_000, 15_000, 30_000, 30_000, 60_000];

/** Somebody has waited for a screen for a moment: the layout draws a line at the top until it is here. */
export const screenOnItsWay = writable(false);
let onTheirWay = 0, sign: ReturnType<typeof setTimeout> | undefined;

/**
 * A screen fetched on demand opens once its words are here too. A production build puts this around the
 * import of everything that says more than the app (`appMessages` in scripts/first-visit-build.ts), so
 * nobody has to think of it, and no screen ever shows the name of a text in place of the text.
 *
 * When the words get lost, the notice about a lost part says so (failedScreenLoad.ts), and the screen still
 * opens by itself once they arrive: most places that open one ask for it a single time.
 */
export async function withLaterWords<Module>(screen: Promise<Module>, pause = pauseOrOnline): Promise<Module> {
	if (!onTheirWay++) sign = setTimeout(() => screenOnItsWay.set(true), 400);
	const words = (async () => {
		for (const ms of AGAIN_AFTER_MS) {
			try { return await laterWords(); } catch (error) {
				if (ms === AGAIN_AFTER_MS[0]) window.dispatchEvent(Object.assign(new Event('vite:preloadError'), { payload: error }));
				await pause(ms);
			}
		}
		return laterWords();
	})();
	try {
		const [module] = await Promise.all([screen, words]);
		return module;
	} finally {
		if (!--onTheirWay) { clearTimeout(sign); screenOnItsWay.set(false); }
	}
}
if (typeof window !== 'undefined') window.__wabiWithWords = withLaterWords;

async function loadMessages(part: 'app' | 'later', code = chosen ?? getInitialLocale()): Promise<void> {
	wantsAll = true;
	const pack = getLanguagePack(code);
	const english = loadPart(BASE_LOCALE, part, ENGLISH[part]);
	if (!pack) return english;
	try {
		await loadPack(pack, part);
	} catch (error) {
		if (part === 'later') throw error; // laterOf asks again, lets English stand in and remembers that this one is missing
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

function show(code: string): void {
	shown = code;
	locale.set(code);
	appLocaleStore.set(code);
	applyDocumentLanguage(code, getLanguagePack(code)?.script ?? 'latin');
}

/**
 * Switch language. Downloads the pack and its fonts first, so the UI never flashes
 * untranslated keys or the wrong typeface. An unknown pack means English; when one cannot be
 * fetched, the language on the screen stays.
 */
export async function setAppLocale(nextLocale: string): Promise<void> {
	const generation = ++switchGeneration;
	chosen = normalizeLocale(nextLocale);
	const pack = getLanguagePack(nextLocale);
	try {
		if (pack) {
			const part = (light && pack.loadLight) || pack.loadDoor;
			const messages = wantsAll || !part ? Promise.all([loadPack(pack, 'app'), loadPack(pack, 'later')]) : part().then((words) => addMessages(pack.code, words));
			await Promise.all([messages, pack.loadFonts?.()]);
		} else if (wantsAll && !(here.has('en app') && here.has('en later'))) {
			// Behind another language English may still be on its way.
			await Promise.all([loadPart(BASE_LOCALE, 'app', ENGLISH.app), loadPart(BASE_LOCALE, 'later', ENGLISH.later)]);
		}
		if (generation !== switchGeneration) return; // a newer choice won
		// A stored language whose pack is not here (yet) stays stored.
		if (pack || nextLocale === BASE_LOCALE) keepChoice(chosen);
		show(chosen);
	} catch (error) {
		console.warn(`[i18n] could not load language pack "${nextLocale}"`, error);
		if (generation !== switchGeneration) return;
		chosen = shown;
		show(shown);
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
