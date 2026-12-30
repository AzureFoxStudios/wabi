import { describe, expect, test } from 'bun:test';
import { COMMANDS, getMatchingCommands } from '../commands';
import { readPayWords, readRoomLine, readSaid, readSearchWords } from './roomCommands';
import { isSettingsCommand } from './settingsCommands';

const kind = (input: string) => { const line = readRoomLine(input); return line?.kind === 'ask' ? `${line.about}:${line.name}` : line ? `${line.name}|${line.rest}` : null; };

describe('a line that starts with "/"', () => {
	test('is a command by its name or another name for it, in any case', () => {
		expect(['/map', '/Map ', '/dm Mira Sol', '/msg mira', '/s cats by:kai', '/cal', '/deletemode', '/pay'].map(kind))
			.toEqual(['map|', 'map|', 'dm|Mira Sol', 'dm|mira', 'search|cats by:kai', 'calendar|', 'delete|', 'pay|']);
	});

	test('is a message when Wabi knows no such command', () => {
		for (const input of ['/shrug', '/shrug why not', '/etc/hosts', '/home/kai/notes', '/', '// a comment', 'say /map', 'and/or', '/ops', '/hi']) expect([input, kind(input)]).toEqual([input, null]);
	});

	test('stays in the field when it is one slip away from a command', () => {
		expect(['/serach cats', '/serch cats', '/calender', '/joournal', '/densty -compact', '/spoiler', '/me'].map(kind))
			.toEqual(['near:search', 'near:search', 'near:calendar', 'near:journal', 'near:density', 'needs_words:spoiler', 'needs_words:me']);
	});

	test('stays in the field when words follow a command that takes none', () => {
		expect(['/journal a bad day', '/home is where the heart is', '/logout now', '/help me'].map(kind))
			.toEqual(['no_words:journal', 'no_words:home', 'no_words:logout', 'no_words:help']);
	});

	test('no entry of the list is only words', () => {
		for (const { name, aliases = [] } of COMMANDS) {
			for (const word of [name, ...aliases]) {
				const line = `/${word} x`;
				expect([line, isSettingsCommand(line) || readRoomLine(line) !== null || readSaid(line) !== null]).toEqual([line, true]);
			}
		}
	});

	test('a name leads to one command only', () => {
		const words = COMMANDS.flatMap(({ name, aliases = [] }) => [name, ...aliases]);
		expect(words.filter((word, index) => words.indexOf(word) !== index)).toEqual([]);
	});

	test('one Enter is enough for a command that stands alone', () => {
		const alone = COMMANDS.filter(({ name }) => { const line = readRoomLine(`/${name} x`); return line?.kind === 'ask' && line.about === 'no_words' && name !== 'help'; });
		expect(alone.length).toBeGreaterThan(8);
		for (const { name } of alone) expect([name, getMatchingCommands(`/${name}`)[0]]).toEqual([name, expect.objectContaining({ name, runs: true })]);
	});
});

describe('words said in a certain way', () => {
	const said = (input: string) => { const line = readSaid(input); return line && [line.dress(line.words), line.spoiler]; };

	test('/me is in italics, line by line', () => {
		expect(said('/me waves at @mira')).toEqual(['*waves at @mira*', false]);
		expect(said('/ME sits down\n\nand sleeps ')).toEqual(['*sits down*\n\n*and sleeps*', false]);
	});

	test('/spoiler covers every line and gives nothing away', () => {
		expect(said('/spoiler the end')).toEqual(['||the end||', true]);
		expect(said('/spoiler one\n\n two ||three||')).toEqual(['||one||\n\n||two three||', true]);
	});

	test('anything else is left alone', () => {
		for (const input of ['/me', '/spoiler ', '/medal for you', '/map x', 'hello', '/etc/me x']) expect([input, said(input)]).toEqual([input, null]);
	});
});

test('/pay takes the first number as the amount, as it was typed', () => {
	expect(['5', '5 pizza', '@sam 12.50 pizza for 2', '5,50', 'pizza', ''].map(readPayWords)).toEqual([
		{ amountInput: '5', description: '' }, { amountInput: '5', description: 'pizza' }, { amountInput: '12.50', description: '@sam pizza for 2' },
		{ amountInput: '5,50', description: '' }, { amountInput: '', description: 'pizza' }, { amountInput: '', description: '' }
	]);
});

test('/search still takes -by and -has', () => {
	expect(readSearchWords('cats -by mira -has image')).toBe('cats by:mira has:image');
	expect(readSearchWords('-by "Mira Sol" well-known')).toBe('by:"Mira Sol" well-known');
});
