import { tick } from 'svelte';
import { CLOSED, copiedText, COVER_TURNED } from '$lib/copiedText';
import { loadHeld } from '$lib/hiddenWords';

export { CLOSED };

/** What takes its own press in words that are open. */
const PRESSED = 'a, button, .flow-place, [data-ref-kind], .mention-token';

/**
 * Whether the list leaves a click on a spoiler to what was clicked. Words toggle between hidden and
 * shown, but a link, a mention, a button or a flow map in them takes its own press. An opened picture or video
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

/** What a page names, a person, a page, a picture, in words that nobody has opened there, and nowhere in open ones. */
export function namedUnderCover(page: ParentNode): string[] {
	const names: { open: string[]; closed: string[] } = { open: [], closed: [] };
	for (const chip of page.querySelectorAll<HTMLElement>('[data-ref-id]')) names[chip.closest(CLOSED) ? 'closed' : 'open'].push(`${chip.dataset.refKind}:${chip.dataset.refId}`);
	return names.closed.filter((name) => !names.open.includes(name));
}

/** What stands readable in a part of a page, for a list of headings, a bookmark or the name of a link: ••• for what nobody opened there. A formula (formulas.ts) is in it as it was written, drawn or not. */
export function readableText(part: Element): string {
	if (part.closest(CLOSED)) return '•••';
	const formulas = part.querySelectorAll<Element & { tex?: string | null }>('wabi-math');
	if (!formulas.length && !part.querySelector(CLOSED)) return part.textContent ?? '';
	const copy = part.cloneNode(true) as Element;
	// A copy of a formula does not know any more how it was written.
	copy.querySelectorAll('wabi-math').forEach((one, index) => { one.textContent = formulas[index].tex ?? formulas[index].textContent; });
	for (const cover of copy.querySelectorAll(CLOSED)) cover.textContent = '•••';
	return copy.textContent ?? '';
}

/** What somebody marked in a part of a page, to quote it: '' for nothing, ••• for what nobody opened there. */
export function markedWords(part: Element): string {
	const marked = getSelection();
	const range = marked?.rangeCount ? marked.getRangeAt(0) : null;
	const at = range?.commonAncestorContainer;
	if (!marked || !range || !at || !part.contains(at) || (at instanceof Element ? at : at.parentElement)?.closest(CLOSED)) return '';
	const copy = document.createElement('div');
	copy.append(range.cloneContents());
	return (copy.querySelector(CLOSED) ? copiedText(copy, '•••') : marked.toString()).trim();
}

/**
 * Hidden words outside a conversation: a wiki page, a journal entry, a forum post, a post in the
 * Reader. A press or a key opens them where they stand and hides them again, and nobody remembers it.
 * Put on what holds the words, with the name of a cover's button; `changed` hears of every press.
 */
export function opensHidden(page: HTMLElement, { label, changed }: { label: string; changed?: () => void }) {
	const dress = (cover: HTMLElement) => {
		const open = cover.classList.contains('revealed');
		cover.tabIndex = open ? -1 : 0;
		for (const [name, value] of [['role', 'button'], ['title', label], ['aria-label', label]]) {
			if (open) cover.removeAttribute(name);
			else cover.setAttribute(name, value);
		}
	};
	const dressAll = () => page.querySelectorAll<HTMLElement>('.spoiler[data-spoiler="true"]').forEach(dress);
	const press = (event: Event) => {
		const target = event.target as Element;
		const cover = target.closest<HTMLElement>('.spoiler[data-spoiler="true"]');
		if (!cover || spoilerKeepsClick(cover, false, target)) return;
		if (cover.classList.toggle('revealed')) loadHeld(cover);
		dress(cover);
		// A closed cover takes the press from the link under it.
		event.preventDefault();
		event.stopPropagation();
		changed?.();
		page.dispatchEvent(new Event(COVER_TURNED));
	};
	const key = (event: KeyboardEvent) => {
		if ((event.key === 'Enter' || event.key === ' ') && (event.target as Element).matches('.spoiler')) press(event);
	};
	// A message list hears every press on the page. This says that the page answers itself.
	page.dataset.opensHidden = '';
	page.addEventListener('click', press, true);
	page.addEventListener('keydown', key);
	const drawnAnew = new MutationObserver(dressAll);
	drawnAnew.observe(page, { childList: true, subtree: true });
	dressAll();
	return {
		update(next: { label: string }) { if (next.label !== label) { label = next.label; dressAll(); } },
		destroy() { drawnAnew.disconnect(); page.removeEventListener('click', press, true); page.removeEventListener('keydown', key); }
	};
}
