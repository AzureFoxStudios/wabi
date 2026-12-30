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
