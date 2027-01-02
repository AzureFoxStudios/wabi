import { describe, expect, spyOn, test } from 'bun:test';
import * as Y from 'yjs';
import en from '../i18n/locales/en.json';
import es from '../i18n/locales/es.json';
import th from '../i18n/locales/th.json';
import { WorkspaceError } from './bridge';
import { Said, spoken, Told } from './serverWords';
import { addSlide, audienceSlides, initialize, NEW_NAMES, collection, readSlides, removedSlides } from './present/model';
import { presetDesign, SEEDS } from './present/nativeScene';

const say = (key: string, options?: { values?: Record<string, string | number> }) => `${key} ${JSON.stringify(options?.values ?? {})}`;

describe('what a person reads about an error', () => {
	test('a sentence made for them, in their language, and never the words of a program', () => {
		expect(spoken(new Told('Too many slides', 'office.slides.most_slides', { max: 200 }), say, 'x', 'cause')).toBe('office.slides.most_slides {"max":200}');
		expect(spoken(new Said('Ya está'), say, 'x', 'cause')).toBe('Ya está');
		expect(spoken(new Error('Unsupported deck data'), say, 'x', 'cause')).toBe('cause');
		expect(spoken(new TypeError('undefined is not a function'), say, 'x', '')).toBe('office.trouble.failed {}');
		const quiet = spyOn(console, 'error').mockImplementation(() => {});
		expect(spoken(new WorkspaceError(403, 'forbidden'), say, 'this file', 'cause')).toBe('office.trouble.readonly.title {"file":"this file"}');
		expect(spoken(new WorkspaceError(429, 'Wait a while', 'too_much_written'), say, 'this file', 'cause')).toBe('limit_refusal.too_much_written {"file":"this file"}');
		expect(spoken(new WorkspaceError(429, 'Too many requests'), say, 'this file', 'cause')).toBe('office.trouble.later.title {"file":"this file"}');
		quiet.mockRestore();
	});
});

describe('what stands on a slide before anybody types', () => {
	test('there are words for it in every language', () => {
		for (const { office } of [en, es, th]) for (const name of Object.keys(SEEDS)) expect(office.slides[`seed_${name}` as keyof typeof office.slides]).toBeTruthy();
	});
	test('a layout takes the words it is given', () => {
		const texts = presetDesign('comparison', '', '', 'paper', { ...SEEDS, title: 'Título', left: 'Izquierda', right: 'Derecha' }).objects.map(({ text }) => text);
		expect(texts).toEqual(['Título', 'Izquierda', 'Derecha']);
	});
	test('a slide without a title gets none in somebody’s language', () => {
		const data = new Y.Doc().getMap<unknown>('data');
		initialize(data, 'Plan', '');
		addSlide(data, { title: '', body: 'Tomatoes' });
		expect(readSlides(data).map(({ title }) => title)).toEqual(['Plan', '']);
	});
	test('an empty new slide that was removed is not offered again, whoever made it', () => {
		for (const { office } of [en, es, th]) {
			expect(NEW_NAMES).toContain(office.slides.new_slide);
			const data = new Y.Doc().getMap<unknown>('data');
			initialize(data, office.slides.untitled, office.slides.first_text);
			expect(audienceSlides(data)[0].body).toBe(office.slides.first_text);
			const id = addSlide(data, { title: office.slides.new_slide });
			collection(data).get(id)!.set('removed', true);
			expect(removedSlides(data)).toEqual([]);
			expect(readSlides(data)).toHaveLength(1);
		}
	});
});
