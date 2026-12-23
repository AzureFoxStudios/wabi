import { expect, test } from 'bun:test';
import { nameMarks, revealHidden } from './nameMarks';

test('what draws nothing is written out', () => {
	expect(revealHidden('ro\u200Bbin')).toBe('ro⟨U+200B⟩bin');
	expect(revealHidden('\u202Enibor')).toBe('⟨U+202E⟩nibor');
	expect(revealHidden('a\u00A0b\u3164')).toBe('a⟨U+00A0⟩b⟨U+3164⟩');
	expect(revealHidden('my helper')).toBe('my helper');
	expect(revealHidden('ผู้ช่วย')).toBe('ผู้ช่วย');
});
test('a name that looks like another one is pointed out', () => {
	expect(nameMarks('robin')).toEqual({ hidden: false, mixed: false, unusual: [] });
	// A Cyrillic o.
	expect(nameMarks('r\u043Ebin')).toEqual({ hidden: false, mixed: true, unusual: ['о U+043E'] });
	expect(nameMarks('ro\u200Bbin')).toEqual({ hidden: true, mixed: false, unusual: ['U+200B'] });
	expect(nameMarks('José').mixed).toBe(false);
	expect(nameMarks('ผู้ช่วย').mixed).toBe(false);
});
