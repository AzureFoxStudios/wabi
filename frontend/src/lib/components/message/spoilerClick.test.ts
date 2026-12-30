import { readFileSync } from 'node:fs';
import { expect, test } from 'bun:test';
import { spoilerKeepsClick } from './spoilerClick';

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

test('hidden words cannot be marked, or they would take the color of a selection', () => {
	const css = readFileSync(new URL('../../../styles/components/ml-spoiler.css', import.meta.url), 'utf8');
	expect(css).toMatch(/\.spoiler:not\(img, video\) \{[^}]*[^-]user-select: none;/);
	expect(css).toMatch(/\.spoiler\.spoiler\.revealed \{[^}]*[^-]user-select: auto;/);
});
