/** One Thai letter and one emoji are one character each, on the page as on the server. */
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { bytes, characters, fitting, parts, SLIDE_BODY, SLIDE_TITLE, tooMany, typed } from './textLimits';
import { addSlide, collection, fromMarkdown, removeSlide, restoreSlide, initialize, readSlides, tooLong, validateNative } from './present/model';

const LETTERS = ['a', 'я', 'ก', '🙂'];

describe('counting', () => {
	for (const letter of LETTERS) test(`${letter}: exactly the limit fits, one more doesn't`, () => {
		expect(characters(letter.repeat(100))).toBe(100);
		expect(tooMany(letter.repeat(100), 100)).toBe(0);
		expect(tooMany(letter.repeat(101), 100)).toBe(1);
		expect(fitting(letter.repeat(101), 100)).toBe(letter.repeat(100));
		// A server from before counts bytes.
		const size = bytes(letter);
		expect(tooMany(letter.repeat(100), size * 100, 'bytes')).toBe(0);
		expect(tooMany(letter.repeat(103), size * 100, 'bytes')).toBe(3);
		expect(tooMany(letter.repeat(100), size * 100 - 1, 'bytes')).toBe(1);
	});
	test('half an emoji counts like the sign the server gets for it', () => {
		expect(characters('\ud83d')).toBe(1);
		expect(tooMany('\ud83d', bytes('\ud83d'), 'bytes')).toBe(0);
	});
});

describe('typing at the limit', () => {
	test('what stood there stays, only the new part is cut', () => {
		expect(typed('abcdef', 'abcXYZdef', 7)).toEqual({ text: 'abcXdef', caret: 4 });
		expect(typed('abcdef', 'abcXdef', 6)).toEqual({ text: 'abcdef', caret: 3 });
		expect(typed('กขค', 'กข🙂🙂ค', 4)).toEqual({ text: 'กข🙂ค', caret: 4 });
		expect(typed('🙂', '🙂🙃', 1)).toEqual({ text: '🙂', caret: 2 });
	});
	test('an emoji is one character, also when letters replace it', () => {
		expect(typed('🙂🙂🙂', 'กขคง', 3)).toEqual({ text: 'กขค', caret: 3 });
		expect(typed('กขค', '🙂🙂', 3)).toBeNull();
	});
	test('below the limit and while shortening nothing is touched', () => {
		expect(typed('abc', 'abcd', 4)).toBeNull();
		expect(typed('abcdefgh', 'abcdefg', 4)).toBeNull();
	});
	test('a text that was too long before takes nothing more', () => {
		expect(typed('abcdefgh', 'abcdXefgh', 4)).toEqual({ text: 'abcdefgh', caret: 4 });
	});
});

describe('slides from a document', () => {
	for (const letter of ['ก', '🙂', 'a']) test(`${letter}: a chapter without headings goes on over several slides`, () => {
		const paragraph = `${letter.repeat(999)}\n\n`, source = `# One\n\n${paragraph.repeat(40)}`;
		const slides = fromMarkdown(source, 'Lesson');
		expect(slides.length).toBeGreaterThan(2);
		expect(tooLong(slides)).toEqual([]);
		expect(slides.map((slide) => slide.title)).toEqual(slides.map(() => 'One'));
		expect(slides.map((slide) => slide.layout).slice(1)).toEqual(slides.slice(1).map(() => 'text'));
		expect(characters(slides.map((slide) => slide.body).join('').replace(/\s/g, ''))).toBe(999 * 40);
	});
	test('a text without a single space is cut too, between two characters', () => {
		const all = parts('🙂'.repeat(SLIDE_BODY * 2 + 5), SLIDE_BODY);
		expect(all.map(characters)).toEqual([SLIDE_BODY, SLIDE_BODY, 5]);
		expect(all.join('')).toBe('🙂'.repeat(SLIDE_BODY * 2 + 5));
	});
	test('a list that goes on on the next slide keeps its indent', () => {
		expect(parts('- one\n\n  - two', 8)).toEqual(['- one', '  - two']);
		expect(parts('- one\n    two', 7)).toEqual(['- one', '    two']);
		expect(parts('one two', 4)).toEqual(['one', 'two']);
	});
	test('a heading as long as a page stands whole in the text', () => {
		const heading = 'ก'.repeat(SLIDE_TITLE + 1), [slide] = fromMarkdown(`# ${heading}\n\nText`, 'Lesson');
		expect(characters(slide.title)).toBe(SLIDE_TITLE);
		expect(slide.body).toBe(`${heading}\n\nText`);
	});
	test('more slides than a deck takes are still refused', () => {
		expect(() => fromMarkdown('word '.repeat(SLIDE_BODY * 30), 'Lesson')).toThrow();
	});
	test('a removed slide that was too long no longer holds up the deck, and Undo brings its text back', () => {
		const doc = new Y.Doc(), data = doc.getMap('data');
		initialize(data, 'Opening');
		const id = addSlide(data, { title: 'Long', body: 'ก'.repeat(SLIDE_BODY + 100) }), undo = new Y.UndoManager(data, { trackedOrigins: new Set(['me']) });
		doc.transact(() => removeSlide(data, id, 'bytes'), 'me');
		expect(readSlides(data)).toHaveLength(1);
		expect(bytes(String(collection(data).get(id)!.get('body')))).toBeLessThanOrEqual(SLIDE_BODY);
		undo.undo();
		expect(readSlides(data)[1].body).toBe('ก'.repeat(SLIDE_BODY + 100));
		doc.destroy();
	});
	test('a slide somebody took away keeps all its text where characters count', () => {
		const doc = new Y.Doc(), data = doc.getMap('data');
		initialize(data, 'Opening');
		const long = 'ก'.repeat(SLIDE_BODY - 100), id = addSlide(data, { title: 'Long', body: long });
		removeSlide(data, id);
		restoreSlide(data, id);
		expect(readSlides(data)[1].body).toBe(long);
		doc.destroy();
	});
	test('a deck names the slide that is too long', () => {
		const doc = new Y.Doc(), data = doc.getMap('data');
		initialize(data, 'Opening');
		const body = collection(data).get(readSlides(data)[0].id)!.get('body') as Y.Text;
		body.delete(0, body.length); body.insert(0, '🙂'.repeat(SLIDE_BODY));
		expect(() => validateNative(data)).not.toThrow();
		body.insert(0, 'กก');
		expect(tooLong(readSlides(data))).toEqual([{ number: 1, part: 'text', over: 2 }]);
		expect(tooLong(readSlides(data), 'bytes')[0].number).toBe(1);
		expect(() => validateNative(data)).toThrow('slide 1');
		doc.destroy();
	});
});
