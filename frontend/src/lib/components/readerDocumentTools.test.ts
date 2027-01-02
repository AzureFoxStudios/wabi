import { describe, expect, test } from 'bun:test';
import Prism, { whenGrammarsHere } from '$lib/prism';
import { SmallElement } from '../../../test/smallPage';
import { clampReaderProgress, findReaderMatches, highlightReaderCodeBlocks, readableCode, readerPageMetrics } from './readerDocumentTools';

describe('reader search', () => {
	test('empty queries do not allocate highlights', () => {
		expect(findReaderMatches('A long document', '   ')).toEqual([]);
	});
	test('searches punctuation literally, not as a regex', () => {
		const text = 'a+b (draft) [x] .* a+b';
		expect(findReaderMatches(text, 'a+b')).toEqual([{ start: 0, end: 3 }, { start: 19, end: 22 }]);
		expect(findReaderMatches(text, '[x]')).toEqual([{ start: 12, end: 15 }]);
		expect(findReaderMatches(text, '.*')).toEqual([{ start: 16, end: 18 }]);
	});
	test('case insensitive matches retain original string offsets', () => {
		expect(findReaderMatches('Torin meets TORIN.', 'torin')).toEqual([{ start: 0, end: 5 }, { start: 12, end: 17 }]);
	});
	test('Unicode before a match does not corrupt offsets', () => {
		const text = 'İ 📖 Chapter two';
		const start = text.indexOf('Chapter');
		expect(findReaderMatches(text, 'chapter')).toEqual([{ start, end: start + 7 }]);
	});
	test('supports Thai text and astral characters', () => {
		expect(findReaderMatches('อ่านหนังสือ อ่านหนังสือ', 'หนังสือ')).toHaveLength(2);
		expect(findReaderMatches('📖 📖', '📖')).toEqual([{ start: 0, end: 2 }, { start: 3, end: 5 }]);
	});
	test('caps work on very long books without truncating source text', () => {
		const source = 'passage '.repeat(20000);
		expect(findReaderMatches(source, 'passage')).toHaveLength(1000);
		expect(findReaderMatches(source, 'passage', 3)).toHaveLength(3);
	});
	test('zero match budget is respected', () => {
		expect(findReaderMatches('text', 'text', 0)).toEqual([]);
	});
});

describe('reader progress and real reflowed page counts', () => {
	test('clamps malformed progress', () => {
		expect(clampReaderProgress(NaN)).toBe(0);
		expect(clampReaderProgress(Infinity)).toBe(0);
		expect(clampReaderProgress(-1)).toBe(0);
		expect(clampReaderProgress(2)).toBe(1);
		expect(clampReaderProgress(0.42)).toBe(0.42);
	});
	test('handles empty and hidden viewports', () => {
		expect(readerPageMetrics(0, 0, 0)).toEqual({ current: 1, total: 1 });
		expect(readerPageMetrics(0, 0, 800)).toEqual({ current: 1, total: 1 });
	});
	test('one viewport is one page', () => {
		expect(readerPageMetrics(0, 800, 800)).toEqual({ current: 1, total: 1 });
	});
	test('exact page boundaries do not create phantom pages', () => {
		expect(readerPageMetrics(800, 2400, 800)).toEqual({ current: 2, total: 3 });
		expect(readerPageMetrics(1600, 2400, 800)).toEqual({ current: 3, total: 3 });
	});
	test('fractional layout rounding is tolerated', () => {
		expect(readerPageMetrics(799.9, 2400.4, 800)).toEqual({ current: 2, total: 3 });
	});
	test('overscroll stays inside the document', () => {
		expect(readerPageMetrics(-80, 2400, 800)).toEqual({ current: 1, total: 3 });
		expect(readerPageMetrics(3000, 2400, 800)).toEqual({ current: 3, total: 3 });
	});
});

describe('code with hidden words in it', () => {
	const cover = (open = false) => new SmallElement('span', { class: open ? 'spoiler revealed' : 'spoiler', 'data-spoiler': 'true' }, ['"Rose"']);
	const block = (...inside: (SmallElement | string)[]) => new SmallElement('pre', { class: 'reader-code-block' }, [new SmallElement('code', {}, ['const answer = ', ...inside, ';'])]);

	test('keeps its covers instead of colors', () => {
		const page = new SmallElement('div', {}, [block('"lamp"'), block(cover()), block(cover(true))]);
		for (const pre of page.querySelectorAll('pre')) Object.assign(pre, { dataset: { readerCode: 'javascript' } });
		highlightReaderCodeBlocks(page as never);
		const drawn = page.querySelectorAll('code') as (SmallElement & { innerHTML?: string })[];
		expect(drawn[0].innerHTML).toContain('token');
		expect(drawn.slice(1).map((code) => [code.innerHTML, code.querySelectorAll('.spoiler').length])).toEqual([[undefined, 1], [undefined, 1]]);
	});
	test('only a block whose language is still to come waits for it, and no longer than somebody reads', async () => {
		const page = globalThis as { document?: unknown; getSelection?: unknown }, before = { document: page.document, getSelection: page.getSelection };
		Object.assign(page, { document: { addEventListener() {}, removeEventListener() {} }, getSelection: () => null });
		try {
			const read = (...languages: string[]) => {
				const blocks = languages.map((readerCode) => Object.assign(block('"lamp"'), { dataset: { readerCode } }));
				return { end: highlightReaderCodeBlocks(new SmallElement('div', {}, blocks) as never), colored: () => blocks.map((pre) => String((pre.querySelector('code') as { innerHTML?: string } | null)?.innerHTML ?? '').includes('token')) };
			};
			const aMoment = () => new Promise((done) => setTimeout(done, 30));
			const others = read('javascript', 'plain', 'kotlin'), closed = read('rust');
			closed.end();
			await aMoment();
			expect([others.colored(), closed.colored(), typeof Prism.languages.rust]).toEqual([[true, false, false], [false], 'undefined']);
			const open = read('css', 'rust');
			await new Promise<void>(whenGrammarsHere);
			expect([open.colored(), closed.colored()]).toEqual([[true, true], [false]]);
		} finally { Object.assign(page, before); }
	});
	test('says ••• for them in the list of code and in a copy, and for all of it under a cover', () => {
		const hidden = new SmallElement('span', { class: 'spoiler', 'data-spoiler': 'true' }, [block('"Rose"')]);
		expect([block(cover()), block(cover(true)), block('1'), hidden.querySelector('pre')!].map((pre) => readableCode(pre as never)))
			.toEqual(['const answer = •••;', 'const answer = "Rose";', 'const answer = 1;', '•••']);
	});
});
