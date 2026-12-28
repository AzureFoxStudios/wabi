/** How news arrives in a Discussion on this device, and whether a row of pictures is heard. No account, no server. */
import { derived, writable } from 'svelte/store';
import { accessibilityReducedMotion } from '../accessibility';
import { profileOsReducedMotion } from '../profileAppearance';

export const NEWS_STYLES = ['write', 'drop', 'flip'] as const;
export type NewsStyle = (typeof NEWS_STYLES)[number];
export interface NewsChoice { style: NewsStyle; sound: boolean }

export const NEWS_CHOICE_KEY = 'wabi.projectNews';

export function readChoice(stored: string | null): NewsChoice {
	let saved: Partial<Record<keyof NewsChoice, unknown>> | null = null;
	try { saved = stored ? JSON.parse(stored) : null; } catch { /* Not ours: the default. */ }
	return { style: NEWS_STYLES.find((style) => style === saved?.style) ?? 'write', sound: saved?.sound !== false };
}
function stored(): string | null {
	try { return localStorage.getItem(NEWS_CHOICE_KEY); } catch { return null; }
}

export const newsChoice = writable<NewsChoice>(readChoice(stored()));

export function chooseNews(change: Partial<NewsChoice>): void {
	newsChoice.update((now) => {
		const next = { ...now, ...change };
		try { localStorage.setItem(NEWS_CHOICE_KEY, JSON.stringify(next)); } catch { /* Holds until the page is closed. */ }
		return next;
	});
}

/** Less motion was asked for, by Wabi's own switch or by the system. */
export const calm = derived([accessibilityReducedMotion, profileOsReducedMotion], ([own, system]) => own || system);
