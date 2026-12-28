/**
 * Which part of a long Settings page is open (SETTINGS_PARTS in settingsFrame.ts). It is remembered while Wabi
 * runs, so coming back to a page lands where you were.
 */
import { writable } from 'svelte/store';
import type { SettingsTab } from './settingsFrame';

export const openedParts = writable<Partial<Record<SettingsTab, string>>>({});

export function openPart(page: SettingsTab, part: string): void {
	openedParts.update((opened) => (opened[page] === part ? opened : { ...opened, [page]: part }));
}

/** What "Search settings" hands to a page: words for its own search box, or the id of a theme. The page takes it with `takePageSearch`. */
export const pageSearch = writable<{ page: SettingsTab; query: string } | null>(null);

/** The query meant for this page, once. */
export function takePageSearch(asked: { page: SettingsTab; query: string } | null, page: SettingsTab): string | null {
	if (asked?.page !== page) return null;
	pageSearch.set(null);
	return asked.query;
}

const REVEAL = 'wabi:settings-reveal';

/** Asks whatever hides this element (a part that is not open, a folded group) to show it. */
export function askToReveal(element: Element): void {
	element.dispatchEvent(new CustomEvent(REVEAL, { bubbles: true }));
}

/** For what hides things: `show` runs when something inside is asked for. */
export function onReveal(node: HTMLElement, show: () => void) {
	node.addEventListener(REVEAL, show);
	return { destroy: () => node.removeEventListener(REVEAL, show) };
}
