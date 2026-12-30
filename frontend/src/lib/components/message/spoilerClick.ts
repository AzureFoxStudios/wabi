import { tick } from 'svelte';

/** A spoiled picture or video that has been clicked open. */
export function isOpenedSpoiler(element: EventTarget | null): boolean {
	return element instanceof Element && element.classList.contains('revealed');
}

/** What takes its own press in words that are open. */
const PRESSED = 'a, button, [data-ref-kind], .mention-token';

/**
 * Whether the list leaves a click on a spoiler to what was clicked. Words toggle between hidden and
 * shown, but a link, a mention or a button in them takes its own press. An opened picture or video
 * does not hide again: the next click enlarges or plays it.
 */
export function spoilerKeepsClick(spoiler: Element, revealAll: boolean, target?: Element): boolean {
	if (!spoiler.classList.contains('revealed')) return false;
	return Boolean(target?.closest(PRESSED)) || (!revealAll && /^(img|video)$/i.test(spoiler.tagName));
}

/** Enter or Space on a cover is a press on it; the list opens it (MessageList.svelte). Put on what holds the words. */
export async function pressCover(event: KeyboardEvent): Promise<void> {
	const cover = event.target as HTMLElement;
	const words = event.currentTarget as HTMLElement;
	const id = cover.dataset.covers;
	if (!id || (event.key !== 'Enter' && event.key !== ' ')) return;
	event.preventDefault();
	cover.click();
	await tick();
	// Hidden words are drawn anew when they open, and the keyboard stays where it was.
	if (!cover.isConnected) words.querySelector<HTMLElement>(`[data-covers="${CSS.escape(id)}"]`)?.focus();
}
