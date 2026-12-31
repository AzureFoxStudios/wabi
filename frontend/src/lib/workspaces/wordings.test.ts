import { describe, expect, test } from 'bun:test';
import { together as joined } from './wordings';

/** The joined text, or null when both changed the same place. */
const together = (...texts: Parameters<typeof joined>) => { const { text, clash } = joined(...texts); return clash ? null : text; };

const base = 'Plan\n\nWe meet on Monday.\nBring bread.\n\nคน 🙂\nThe end.';

describe('two people change one text', () => {
	test('different lines: both changes are in it', () => {
		expect(together(base, base.replace('Monday', 'Tuesday'), base.replace('The end.', 'The end!'))).toBe(base.replace('Monday', 'Tuesday').replace('The end.', 'The end!'));
		expect(together(base, base.replace('Bring bread.\n', ''), `${base}\nPS: 🙂`)).toBe(`${base.replace('Bring bread.\n', '')}\nPS: 🙂`);
		expect(together(base, `Title\n${base}`, base.replace('คน 🙂', 'ทุกคน'))).toBe(`Title\n${base.replace('คน 🙂', 'ทุกคน')}`);
	});
	test('several places each, in any order', () => {
		const mine = base.replace('Plan', 'Our plan').replace('The end.', 'Bye.'), theirs = base.replace('Bring bread.', 'Bring bread.\nBring milk.');
		const both = 'Our plan\n\nWe meet on Monday.\nBring bread.\nBring milk.\n\nคน 🙂\nBye.';
		expect(together(base, mine, theirs)).toBe(both);
		expect(together(base, theirs, mine)).toBe(both);
	});
	test('the same change twice counts once', () => {
		const next = base.replace('Monday', 'Friday');
		expect(together(base, `${next}\nMine.`, next)).toBe(`${next}\nMine.`);
	});
	test('only one of them changed anything', () => {
		expect(together(base, base, `${base}!`)).toBe(`${base}!`);
		expect(together(base, `${base}!`, base)).toBe(`${base}!`);
	});
	test('the same line, or right beside it, is for a person to decide', () => {
		expect(together(base, base.replace('Monday', 'Tuesday'), base.replace('Monday', 'Friday'))).toBeNull();
		expect(together(base, base.replace('Bring bread.', ''), base.replace('Bring bread.', 'Bring two breads.'))).toBeNull();
		expect(together(base, `${base}\nMine.`, `${base}\nTheirs.`)).toBeNull();
	});
	test('every change is in it, old lines stay and removed ones are gone, whatever they are', () => {
		let seed = 7;
		const next = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
		for (let round = 0; round < 400; round++) {
			const lines = Array.from({ length: 3 + next(12) }, () => `line ${next(5)}`), edit = (mark: string) => { const own = [...lines]; for (let i = 0; i <= next(3); i++) own.splice(next(own.length + 1), next(2), `${mark}${round}-${i}`); return own.join('\n'); };
			const mine = edit('mine'), theirs = edit('theirs'), both = together(lines.join('\n'), mine, theirs);
			if (both === null) continue;
			for (const mark of [...mine.split('\n').filter((line) => line.startsWith('mine')), ...theirs.split('\n').filter((line) => line.startsWith('theirs'))]) expect(both.split('\n')).toContain(mark);
			expect(together(lines.join('\n'), theirs, mine)).toBe(both);
			const count = (text: string, line: string) => text.split('\n').filter((one) => one === line).length;
			for (const line of new Set(lines)) expect(count(both, line)).toBe(count(mine, line) + count(theirs, line) - count(lines.join('\n'), line));
		}
	});
	test('where both changed the same place mine stands, and nothing else of theirs is lost', () => {
		const theirs = `${base.replace('Plan', 'Their plan').replace('Bring bread.', 'Bring milk.')}\nPS.`, mine = base.replace('Plan', 'My plan');
		expect(joined(base, mine, theirs)).toEqual({ text: `${base.replace('Plan', 'My plan').replace('Bring bread.', 'Bring milk.')}\nPS.`, clash: 'place' });
		// Once theirs is the start, the same wording goes out as it is.
		expect(joined(theirs, joined(base, mine, theirs).text, theirs).clash).toBe(false);
	});
	test('a file with the line ends of Windows is no change of every line', () => {
		const file = base.replaceAll('\n', '\r\n');
		expect(joined(file, base.replace('Monday', 'Tuesday'), file.replace('The end.', 'The end!'))).toEqual({ text: base.replace('Monday', 'Tuesday').replace('The end.', 'The end!'), clash: false });
	});
	test('where a long text was rewritten far apart nothing is guessed: mine stays as it is, and that is said', () => {
		const long = Array.from({ length: 6000 }, (_, at) => `line ${at}`), mine = [...long], theirs = [...long];
		mine[10] = 'mine'; mine[5900] = 'mine too'; theirs[3000] = 'theirs';
		expect(joined(long.join('\n'), mine.join('\n'), theirs.join('\n'))).toEqual({ text: mine.join('\n'), clash: 'unknown' });
	});
	test('a text of as many lines as a file can have is joined, and quickly', () => {
		const long = Array.from({ length: 500_000 }, (_, at) => String(at % 10)), mine = [...long], theirs = [...long];
		mine[10] = 'mine'; mine[490_000] = 'mine too'; theirs[499_990] = 'theirs';
		const started = performance.now(), both = together(long.join('\n'), mine.join('\n'), theirs.join('\n'))!;
		expect(performance.now() - started).toBeLessThan(1000);
		expect(both.split('\n').filter((line) => /mine|theirs/.test(line))).toEqual(['mine', 'mine too', 'theirs']);
	});
});
