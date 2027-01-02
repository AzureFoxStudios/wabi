/**
 * Language packs.
 *
 * English is the base language and is bundled. Every other language is a pack that is
 * downloaded only when someone chooses it, together with the typeface its script needs.
 * An addon (or operator) can add a language at runtime with `registerLanguagePack`
 * without touching core code.
 */

import type { addMessages } from 'svelte-i18n';

export type MessageTree = Parameters<typeof addMessages>[1];

/** Drives which typeface roles apply (`data-script` on <html>, see styles/typography.css). */
export type LanguageScript = 'latin' | 'thai';

export interface LanguagePack {
	code: string;
	/** Name of the language in that language, shown in the picker. */
	label: string;
	script: LanguageScript;
	/** Resolves the message tree. Dynamic imports keep packs out of the main bundle. */
	load: () => Promise<MessageTree>;
	/** What `load` left out because nothing that opens with the app says it (scripts/first-visit-build.ts). Without it `load` brings everything. */
	loadLater?: () => Promise<MessageTree>;
	/** The few parts the sign-in page needs (door/sections.ts). Without it the whole tree is loaded there too. */
	loadDoor?: () => Promise<MessageTree>;
	/** What an invitation says (LIGHT_SECTIONS there). Without it the door's words are loaded there too. */
	loadLight?: () => Promise<MessageTree>;
	/** Has every string English has (scripts/check-i18n.mjs), so showing the app need not wait for English. */
	complete?: boolean;
	/** Loads the faces the script needs (a no-op for Latin, which ships with the base). */
	loadFonts?: () => Promise<unknown>;
}

/**
 * Font files each non-Latin script's pack loads. The loaders in the registrations below import these
 * same paths (Vite needs static import strings); src/lib/i18n/fontCoverage.test.ts checks both.
 */
export const SCRIPT_FONT_FILES: Partial<Record<LanguageScript, string[]>> = {
	thai: [
		'@fontsource/noto-sans-thai/thai-400.css',
		'@fontsource/noto-sans-thai/thai-500.css',
		'@fontsource/noto-sans-thai/thai-700.css',
		'@fontsource/noto-serif-thai/thai-400.css',
		'@fontsource/noto-serif-thai/thai-600.css'
	]
};

export const BASE_LOCALE = 'en';

const packs = new Map<string, LanguagePack>();

export function registerLanguagePack(pack: LanguagePack): void {
	packs.set(pack.code, pack);
}

export function getLanguagePack(code: string | null | undefined): LanguagePack | undefined {
	return code ? packs.get(code) : undefined;
}

export function listLanguagePacks(): LanguagePack[] {
	return [...packs.values()];
}

registerLanguagePack({
	code: 'es',
	label: 'Español',
	script: 'latin',
	complete: true,
	loadDoor: async () => (await import('./door/es')).default,
	loadLight: async () => (await import('./light/es')).default,
	load: async () => (await import('./app/es')).default,
	loadLater: async () => (await import('./later/es')).default
});

registerLanguagePack({
	code: 'th',
	label: 'ไทย',
	script: 'thai',
	complete: true,
	loadDoor: async () => (await import('./door/th')).default,
	loadLight: async () => (await import('./light/th')).default,
	load: async () => (await import('./app/th')).default,
	loadLater: async () => (await import('./later/th')).default,
	loadFonts: () =>
		Promise.all([
			import('@fontsource/noto-sans-thai/thai-400.css'),
			import('@fontsource/noto-sans-thai/thai-500.css'),
			import('@fontsource/noto-sans-thai/thai-700.css'),
			import('@fontsource/noto-serif-thai/thai-400.css'),
			import('@fontsource/noto-serif-thai/thai-600.css')
		])
});
