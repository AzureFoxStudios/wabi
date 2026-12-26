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
