import { afterEach, describe, expect, test } from 'bun:test';
import { setChatAliases } from '../chatEnhancements';
import { COMMANDS, getMatchingCommands } from '../commands';
import { readPayWords, readRoomLine, readSaid, readSearchWords } from './roomCommands';
import { isSettingsCommand } from './settingsCommands';
import { readPollCommand } from '$lib/polls/block';

const kind = (input: string) => { const line = readRoomLine(input); return line?.kind === 'ask' ? `${line.about}:${line.name}` : line ? `${line.name}|${line.rest}` : null; };

describe('a line that starts with "/"', () => {
	afterEach(() => setChatAliases([]));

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
		// In a short name only a doubled or a swapped letter is a slip: "/say" is not "/pay".
		expect(['/payy 5', '/dmm mira', '/pya 5', '/mpa', '/md mira', '/say hi', '/tap', '/x'].map(kind))
			.toEqual(['near:pay', 'near:dm', 'near:pay', 'near:map', 'near:dm', null, null, null]);
	});

	test('names the command of the staff only to the staff', () => {
		expect(readRoomLine('/delet', true)).toMatchObject({ kind: 'ask', about: 'near', name: 'delete' });
		expect(readRoomLine('/delet')).toBeNull();
	});

	test('stays in the field when words follow a command that takes none', () => {
		expect(['/journal a bad day', '/home is where the heart is', '/logout now', '/help me'].map(kind))
			.toEqual(['no_words:journal', 'no_words:home', 'no_words:logout', 'no_words:help']);
	});

	test('no entry of the list is only words', () => {
		for (const { name, aliases = [] } of COMMANDS) {
			for (const word of [name, ...aliases]) {
				const line = `/${word} x`;
				expect([line, isSettingsCommand(line) || readPollCommand(line) !== null || readRoomLine(line) !== null || readSaid(line) !== null]).toEqual([line, true]);
			}
		}
	});

	test('a name leads to one command only', () => {
		const words = COMMANDS.flatMap(({ name, aliases = [] }) => [name, ...aliases]);
		expect(words.filter((word, index) => words.indexOf(word) !== index)).toEqual([]);
	});

	test('leaves the list when the person uses its name for something of their own', () => {
		const names = (input: string) => getMatchingCommands(input).map(({ name }) => name);
		expect(names('/map')).toContain('map');
		setChatAliases([{ id: '1', trigger: '/map', replacement: 'The map is on the wall.', enabled: true }, { id: '2', trigger: '/3d', replacement: 'x', enabled: false }]);
		expect(names('/map')).not.toContain('map');
		expect(names('/3d')).toContain('3d');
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

test('/pay knows the amount by its sign before any other number', () => {
	expect(['10€', 'for 2 pizzas 10€', '€12,50 lunch', 'lunch 5 €', '1.250,50 rent', '5, please', '2nd round 7.50', '2 of 3', '$ 5.'].map(readPayWords)).toEqual([
		{ amountInput: '10€', description: '' }, { amountInput: '10€', description: 'for 2 pizzas' }, { amountInput: '€12,50', description: 'lunch' },
		{ amountInput: '5€', description: 'lunch' }, { amountInput: '1.250,50', description: 'rent' }, { amountInput: '5', description: 'please' },
		{ amountInput: '7.50', description: '2nd round' }, { amountInput: '2', description: 'of 3' }, { amountInput: '$5', description: '' }
	]);
});

test('/pay leaves a sign with the number it stands behind', () => {
	const cases: [rest: string, amountInput: string, description: string][] = [
		['10 € 2 pizzas', '10€', '2 pizzas'], ['100 ฿ 2 beers', '100฿', '2 beers'], ['dinner 12 € 3 people', '12€', 'dinner 3 people'],
		['10€ 2 pizzas', '10€', '2 pizzas'], ['tickets 5€ 7 pm', '5€', 'tickets 7 pm'], ['1 250,50 € rent', '1250,50€', 'rent'],
		['1 250,50 rent', '1250,50', 'rent'], ['5 100 roses', '5', '100 roses']
	];
	for (const [rest, amountInput, description] of cases) expect([rest, readPayWords(rest)]).toEqual([rest, { amountInput, description }]);
});

test('/search still takes -by and -has', () => {
	expect(readSearchWords('cats -by mira -has image')).toBe('cats by:mira has:image');
	expect(readSearchWords('-by "Mira Sol" well-known')).toBe('by:"Mira Sol" well-known');
});
