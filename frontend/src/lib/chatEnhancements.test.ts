import { describe, expect, test } from 'bun:test';
import { applyChatFilter, expandInputWithChatAlias, isChatAlias, type ChatFilterSettings } from './chatEnhancements';

const own = (trigger: string, replacement: string, enabled = true) => ({ id: trigger, trigger, replacement, enabled });

describe('your own shortcuts', () => {
	test('stand for their text, with the words after them where you put them', () => {
		const list = [own('/shrug', '¯\\_(ツ)_/¯'), own('/hi', 'Hello {ARGS}!')];
		expect(expandInputWithChatAlias('/shrug', list)).toBe('¯\\_(ツ)_/¯');
		expect(expandInputWithChatAlias(' /SHRUG no idea ', list)).toBe('¯\\_(ツ)_/¯ no idea');
		expect(expandInputWithChatAlias('/hi Mira', list)).toBe('Hello Mira!');
		expect(expandInputWithChatAlias('/hi', list)).toBe('Hello !');
	});

	test('keep the words after them as they were written', () => {
		const list = [own('/say', '{args}'), own('/tell', '> {args}')];
		expect(expandInputWithChatAlias('/say a$&b $$', list)).toBe('a$&b $$');
		expect(expandInputWithChatAlias('/tell one\n  two', list)).toBe('> one\n  two');
	});

	test('may be named with several words; the longest name wins', () => {
		const list = [own('/good', 'Good!'), own('/good night', 'Sleep well.')];
		expect(expandInputWithChatAlias('/good night', list)).toBe('Sleep well.');
		expect(expandInputWithChatAlias('/good nightmare', list)).toBe('Good! nightmare');
	});

	test('leave every other line alone', () => {
		const list = [own('/shrug', 'x'), own('/off', 'y', false), own('/empty', '')];
		for (const line of ['/shrugs', 'say /shrug', '/off', '/empty', '  two spaces ', '/']) {
			expect(isChatAlias(line, list)).toBe(false);
			expect(expandInputWithChatAlias(line, list)).toBe(line);
		}
		expect(isChatAlias('/shrug and more', list)).toBe(true);
	});
});

test('the chat filter puts in what you chose, whatever signs are in it', () => {
	const settings: ChatFilterSettings = { enabled: true, mode: 'censor', terms: ['rumor'], replacement: '$&!', applyToIncoming: true, applyToOutgoing: true };
	expect(applyChatFilter('A Rumor', 'incoming', settings).text).toBe('A $&!');
});
