import { expect, test } from 'bun:test';
import { bothLists, bothTexts, mergeText } from './bothTexts';

test('two texts of one day: one that says it all is enough, otherwise both stay', () => {
	expect(bothTexts('The tiles came', 'The tiles came')).toBe('The tiles came');
	expect(bothTexts('The tiles came. Grey ones.', 'The tiles came.')).toBe('The tiles came. Grey ones.');
	expect(bothTexts('The tiles came.', 'The tiles came.\n\nGrey ones.')).toBe('The tiles came.\n\nGrey ones.');
	expect(bothTexts('The tiles came.', '')).toBe('The tiles came.');
	expect(bothTexts('Rain all day.', 'The tiles came.')).toBe('Rain all day.\n\nThe tiles came.');
});

test('two lists of one day: what either added is there, what either took out is not', () => {
	expect(bothLists(['a', 'b', 'new'], ['a', 'mine'], ['a', 'b'])).toEqual(['a', 'new', 'mine']);
	expect(bothLists(['a'], ['a', 'b'], ['a', 'b'])).toEqual(['a']);
	// Nobody knows what both began with.
	expect(bothLists(['a', 'b'], ['b', 'c'])).toEqual(['a', 'b', 'c']);
	expect(bothLists([{ name: 'Ben', at: 1 }], [{ name: 'Ben', at: 2 }], [], (one) => one.name)).toEqual([{ name: 'Ben', at: 1 }]);
});

test('one text that two windows changed: what both left alone is there once', () => {
	expect(mergeText('a\nb\nc', 'a\nb\nc\nx', 'new\na\nb\nc')).toBe('new\na\nb\nc\nx');
	expect(mergeText('- a\n- b', '- a\n- b\n- x', '- a\n- b\n- y')).toBe('- a\n- b\n- x\n- y');
	expect(mergeText('', 'The brass one', 'Ask about the cable')).toBe('The brass one\n\nAsk about the cable');
	// What one of them took out stays out, and a line that both changed is there as each wrote it.
	expect(mergeText('a\nb\nc', 'a\nc', 'a\nb\nc\nd')).toBe('a\nc\nd');
	expect(mergeText('a\nred\nc', 'a\ngreen\nc', 'a\nblue\nc')).toBe('a\ngreen\n\nblue\nc');
	expect(mergeText('', 'covered', 'red')).toBe('covered\n\nred');
	expect(mergeText('old', 'old', '')).toBe('');
	expect(mergeText('old', 'three long paragraphs', '')).toBe('three long paragraphs');
	// Merged once more, nothing comes twice.
	expect(mergeText('', 'The brass one\n\nAsk about the cable', 'The brass one')).toBe('The brass one\n\nAsk about the cable');
});
