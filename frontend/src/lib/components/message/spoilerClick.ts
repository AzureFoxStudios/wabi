/** A spoiled picture or video that has been clicked open. */
export function isOpenedSpoiler(element: EventTarget | null): boolean {
	return element instanceof Element && element.classList.contains('revealed');
}

/**
 * Whether the list leaves a click on a spoiler to the element itself. Words toggle between hidden and
 * shown. An opened picture or video does not hide again: the next click enlarges or plays it.
 */
export function spoilerKeepsClick(spoiler: Element, revealAll: boolean): boolean {
	return !revealAll && /^(img|video)$/i.test(spoiler.tagName) && spoiler.classList.contains('revealed');
}
