import { describe, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { applyChatFilter, chatFilterStore, expandInputWithChatAlias, isLoneAlias, setChatFilterSettings, type ChatFilterSettings } from './chatEnhancements';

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
			expect(expandInputWithChatAlias(line, list)).toBe(line);
		}
	});

	test('take Enter from an open list only while nothing follows them', () => {
		const list = [own('/shrug', 'x'), own('/good night', 'y'), own('/off', 'z', false)];
		const lines = ['/shrug', ' /SHRUG ', '/good night', '/shrug and more', '/shrug :smi', '/shrugs', '/off', 'shrug'];
		expect(lines.filter((line) => isLoneAlias(line, list))).toEqual(['/shrug', ' /SHRUG ', '/good night']);
	});
});

describe('the chat filter', () => {
	const settings: ChatFilterSettings = { enabled: true, mode: 'censor', terms: ['rumor', 'kai'], replacement: '•••', applyToIncoming: true, applyToOutgoing: true };
	const filtered = (text: string, change: Partial<ChatFilterSettings> = {}) => applyChatFilter(text, 'outgoing', { ...settings, ...change }).text;

	test('puts in what you chose, whatever signs are in it', () => {
		expect(filtered('A Rumor', { replacement: '$&!' })).toBe('A $&!');
	});

	test('covers words, and leaves whole what a cut would break', () => {
		expect(filtered('A rumor: https://example.org/rumor/1, `rumor()`, :rumor:, @kai, #rumor and ^rumor-list. Rumors!'))
			.toBe('A •••: https://example.org/rumor/1, `rumor()`, :rumor:, @kai, #rumor and ^rumor-list. •••s!');
		expect(filtered('```\nrumor\n```\nrumor')).toBe('```\nrumor\n```\n•••');
	});

	test('covers a name, a link or an emoji you blocked as such', () => {
		expect(filtered('hi @Kai :rumor: https://bad.example/a?b www.fine.example', { terms: ['@kai', ':rumor:', 'bad.example'] })).toBe('hi ••• ••• ••• www.fine.example');
	});

	test('keeps back a whole message for a word anywhere in it', () => {
		expect(applyChatFilter('https://example.org/rumor', 'outgoing', { ...settings, mode: 'hide' }).hidden).toBe(true);
	});

	test('uses dots, because stars alone on a line draw a rule through the chat', () => {
		// The stars were the default, and every device has them stored.
		setChatFilterSettings({ replacement: '***' });
		expect(get(chatFilterStore).replacement).toBe('•••');
	});
});
