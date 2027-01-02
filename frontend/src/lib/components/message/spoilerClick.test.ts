import { readFileSync } from 'node:fs';
import { expect, test } from 'bun:test';
import { SmallElement } from '../../../../test/smallPage';
import { markedWords, namedUnderCover, readableText, spoilerKeepsClick } from './spoilerClick';

const spoiler = (tagName: string, revealed: boolean) =>
	({ tagName, classList: { contains: (name: string) => revealed && name === 'revealed' } }) as unknown as Element;

test('the second click on an opened picture or video goes to it', () => {
	expect(spoilerKeepsClick(spoiler('IMG', true), false)).toBe(true);
	expect(spoilerKeepsClick(spoiler('VIDEO', true), false)).toBe(true);
});

test('the list still opens a hidden one, toggles words, and takes the reveal-all click', () => {
	expect(spoilerKeepsClick(spoiler('IMG', false), false)).toBe(false);
	expect(spoilerKeepsClick(spoiler('SPAN', true), false)).toBe(false);
	expect(spoilerKeepsClick(spoiler('IMG', true), true)).toBe(false);
});

test('a link, a mention or a button in opened words takes its own press', () => {
	const words = spoiler('SPAN', true);
	const on = (what: string) => ({ closest: (selector: string) => (selector.split(', ').includes(what) ? {} : null) }) as unknown as Element;
	for (const what of ['a', 'button', '[data-ref-kind]', '.mention-token']) {
		for (const revealAll of [false, true]) expect(spoilerKeepsClick(words, revealAll, on(what))).toBe(true);
		expect(spoilerKeepsClick(spoiler('SPAN', false), false, on(what))).toBe(false);
	}
	expect(spoilerKeepsClick(words, false, on('em'))).toBe(false);
});

test('a link is called by what stands readable on it, and the page stays as it is', () => {
	/** A link with a cover in its words, or with that cover open. */
	const link = (open: boolean, cover = { textContent: 'butler' }): Element => {
		const closed = open ? [] : [cover];
		return { get textContent() { return `Rose, the ${cover.textContent}`; }, querySelector: () => closed[0] ?? null, querySelectorAll: () => closed, cloneNode: () => link(open, { ...cover }), closest: () => null } as unknown as Element;
	};
	const shut = link(false);
	expect(readableText(shut)).toBe('Rose, the •••');
	expect(shut.textContent).toBe('Rose, the butler');
	expect(readableText(link(true))).toBe('Rose, the butler');
});

test('what lies under a closed cover itself is called •••, and by its words once that is open', () => {
	for (const [open, called] of [[false, '•••'], [true, 'the butler']] as const) {
		const cover = new SmallElement('span', { class: open ? 'spoiler revealed' : 'spoiler', 'data-spoiler': 'true' }, [new SmallElement('pre', {}, ['the butler'])]);
		expect(readableText(cover.querySelector('pre') as unknown as Element)).toBe(called);
	}
});

test('a formula is called by what was written, also once it is drawn and beside a cover', () => {
	// A copy of the element does not know how it was written: only the one on the page does.
	const drawn = () => Object.assign(new SmallElement('wabi-math', {}, ['x2']), { tex: 'x^2' });
	const heading = (...more: (SmallElement | string)[]) => new SmallElement('h2', {}, ['The ', drawn(), ...more]) as unknown as Element;
	expect(readableText(heading(' rule'))).toBe('The x^2 rule');
	const cover = new SmallElement('span', { class: 'spoiler', 'data-spoiler': 'true' }, ['the butler ', drawn()]);
	expect(readableText(heading(' of ', cover))).toBe('The x^2 of •••');
});

test('a page that is linked in open words too is no secret, and another thing with its number is another thing', () => {
	const chip = (refKind: string, refId: string, closed: boolean) => ({ dataset: { refKind, refId }, closest: () => (closed ? {} : null) });
	const chips = [chip('wiki_page', '1', true), chip('wiki_page', '1', false), chip('gallery_work', '2', true), chip('wiki_page', '2', false), chip('forum_post', '3', true)];
	expect(namedUnderCover({ querySelectorAll: () => chips } as unknown as ParentNode)).toEqual(['gallery_work:2', 'forum_post:3']);
});

test('what somebody marks to quote it keeps its lines, the blanks of code and the cells of a table', () => {
	const node = (name: string, inside: (SmallElement | string)[] = [], attributes = {}) => new SmallElement(name, attributes, inside);
	const cover = (open: boolean) => node('span', ['the butler'], { class: open ? 'spoiler revealed' : 'spoiler', 'data-spoiler': 'true' });
	const quoted = (...parts: (SmallElement | string)[]) => {
		const post = { contains: () => true, closest: () => null };
		Object.assign(globalThis, {
			Element: SmallElement, document: { createElement: (name: string) => node(name) },
			getSelection: () => ({ rangeCount: 1, getRangeAt: () => ({ commonAncestorContainer: { parentElement: post }, cloneContents: () => parts }), toString: () => 'what the browser says' })
		});
		return markedWords(post as unknown as Element);
	};
	const code = 'for one in all:\n\n    row(one)';
	expect(quoted(node('p', ['it was ', cover(false)]), '\n', node('pre', [node('code', [code])]), '\n', node('table', [node('tr', [node('td', ['who']), node('td', ['key'])])]))).toBe(`it was •••\n\n${code}\nwho\tkey`);
	expect(quoted(node('p', ['it was ', cover(true)]))).toBe('what the browser says');
	// Line ends between the parts of a table are none of its words.
	const rows = node('table', ['\n', node('thead', ['\n', node('tr', ['\n', node('th', ['who']), '\n', node('th', ['what']), '\n']), '\n']), '\n', node('tbody', ['\n', node('tr', [node('td', ['Tea']), '\n', node('td', [cover(false)])]), '\n'])]);
	expect(quoted(rows)).toBe('who\twhat\nTea\t•••');
});

test('hidden words cannot be marked, or they would take the color of a selection', () => {
	const css = readFileSync(new URL('../../../styles/components/ml-spoiler.css', import.meta.url), 'utf8');
	expect(css).toMatch(/\.spoiler:not\(img, video\) \{[^}]*[^-]user-select: none;/);
	expect(css).toMatch(/\.spoiler\.spoiler\.revealed \{[^}]*[^-]user-select: auto;/);
});
