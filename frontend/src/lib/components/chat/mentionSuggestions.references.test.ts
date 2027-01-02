import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { writable } from 'svelte/store';

const channels = writable<unknown[]>([]);
mock.module('$lib/channelStore', () => ({ channels }));
mock.module('$lib/placeStore', () => ({ placeRegistry: writable([]), placeRegistryScope: writable(null) }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => 'https://wabi.test' }));
mock.module('$lib/groupAccess', () => ({ groupMembership: { realm: () => JSON.stringify(['https://wabi.test', 1]), onContextChanged: () => {} }, groupContext: () => ({ server: 'https://wabi.test', account: 1 }) }));

let files: Array<{ channelId: string; project: string; path: string }> = [];
mock.module('$lib/referenceSources', () => ({ searchCodeFiles: (query: string, _limit: number, wants = (_path: string) => true) => files.filter((file) => `${file.project}/${file.path}`.includes(query) && wants(file.path)) }));
const { clearObjectRefs, registerObjectRef } = await import('$lib/objectRefRegistry');
const { applyMentionToInput, computeMentionSuggestions, referenceSectionsNeeded } = await import('./mentionSuggestions');
const { referenceText } = await import('$lib/referenceText');

const ask = (text: string) => computeMentionSuggestions(text, text.length, [], undefined);
const labels = (text: string) => ask(text).suggestions.map((item) => item.label);
const page = (id: string, title: string, slug: string, updatedAt = 1) => registerObjectRef({ kind: 'wiki_page', id, title, slug, channelId: 'ch_a', updatedAt });

beforeEach(() => {
	channels.set([{ id: 'ch_a', name: 'manual', type: 'wiki' }, { id: 'ch_b', name: 'talk', type: 'forum' }, { id: 'ch_c', name: 'app', type: 'lore' }]);
	clearObjectRefs();
	page('page_1', 'Old guide', 'old-guide', 1);
	page('page_2', 'New guide', 'new-guide', 2);
	page('page_3', 'คู่มือ', '', 0);
	registerObjectRef({ kind: 'forum_post', id: 'post_1', title: 'Guide questions', slug: 'guide-questions', channelId: 'ch_b' });
	files = [{ channelId: 'ch_c', project: 'app', path: 'src/#1/@main.ts' }];
});

describe('^ suggestions', () => {
	test('^ alone names the kinds of room there are', () => {
		expect(labels('see ^')).toEqual(['^w/', '^f/', '^c/', '^b/']);
		expect(ask('2^').show).toBe(false);
		expect(ask('2^10').show).toBe(false);
	});
	test('a kind alone shows its newest first, and only that kind', () => {
		expect(labels('^w/')).toEqual(['New guide', 'Old guide', 'คู่มือ']);
		expect(labels('^f/gui')).toEqual(['Guide questions']);
		expect(labels('^gui').sort()).toEqual(['Guide questions', 'New guide', 'Old guide']);
	});
	test('^b/ lists the PDF and EPUB files of projects and galleries', () => {
		files.push({ channelId: 'ch_c', project: 'app', path: 'books/Garden.pdf' });
		registerObjectRef({ kind: 'gallery_work', id: 'g1', title: 'garden.epub', slug: 'garden-epub', channelId: 'ch_g' });
		registerObjectRef({ kind: 'gallery_work', id: 'g2', title: 'garden.png', slug: 'garden-png', channelId: 'ch_g' });
		expect(labels('^b/')).toEqual(['Garden.pdf', 'garden.epub']);
		expect(ask('^b/').suggestions.map((item) => item.value)).toEqual(['^c/#app/books/Garden.pdf', 'g/garden-epub']);
		expect(referenceSectionsNeeded('^b/')).toEqual(['c', 'g']);
	});
	test('a covered work goes into a message by its number, and its name finds nothing', () => {
		registerObjectRef({ kind: 'gallery_work', id: 'album-1-item-9', title: 'Spoiler', slug: 'the-butler-did-it', channelId: 'ch_g', covered: true });
		expect(ask('^g/spoi').suggestions.map((item) => item.value)).toEqual(['g/album-1-item-9']);
		expect(labels('^g/butler')).toEqual([]);
	});
	test('whoever uncovered a work finds it by its name, and what they send does not say it', () => {
		registerObjectRef({ kind: 'gallery_work', id: 'album-1-item-8', title: 'The Butler.png', sentAs: 'Spoiler', slug: 'the-butler-png', channelId: 'ch_g', covered: true });
		const { suggestions, tokenStart } = ask('^g/butler');
		expect(suggestions.map((item) => item.label)).toEqual(['The Butler.png']);
		const applied = applyMentionToInput('^g/butler', [], suggestions[0], tokenStart, 9);
		expect(applied.input).toBe('^g/album-1-item-8 ');
		expect(JSON.stringify(applied.entities)).not.toMatch(/butler/i);
		expect(applied.entities[0].label).toBe('Spoiler');
		registerObjectRef({ kind: 'gallery_work', id: 'album-1-item-8b', title: 'Another', slug: 'album-1-item-8', channelId: 'ch_g' });
		expect(referenceText(suggestions[0], 'https://wabi.test')).toMatch(/^\[Spoiler\]\(/);
	});
	test('signs inside a path do not start another list', () => {
		expect(labels('^c/#app/src/#1/@m')).toEqual(['@main.ts']);
	});
	test('only what is typed is asked for', () => {
		expect(referenceSectionsNeeded('hello')).toEqual([]);
		expect(referenceSectionsNeeded('see ^')).toEqual([]);
		expect(referenceSectionsNeeded('see ^w/')).toEqual(['w']);
		expect(referenceSectionsNeeded('see ^c/#app/x')).toEqual(['c']);
		expect(referenceSectionsNeeded('see ^gui')).toEqual(['w', 'f', 'g']);
	});
	test('a chosen page is linked by its id, and a link behind it moves along', () => {
		const text = 'see ^w/new then @Mira';
		const mira = { kind: 'user' as const, start: 16, end: 21, targetId: 'Mira', label: 'Mira', displayText: '@Mira' };
		const result = computeMentionSuggestions(text, 10, [], undefined);
		const applied = applyMentionToInput(text, [mira], result.suggestions[0], result.tokenStart, 10);
		expect(applied.input).toBe('see ^w/new-guide  then @Mira');
		for (const entity of applied.entities) expect(applied.input.slice(entity.start, entity.end)).toBe(entity.displayText as string);
		expect(applied.entities[0]).toMatchObject({ kind: 'wiki_page', targetId: 'page_2', label: 'New guide' });
	});
	test('a menu row leads on and a file becomes a code link', () => {
		const menu = ask('^');
		expect(applyMentionToInput('^', [], menu.suggestions[0], menu.tokenStart, 1)).toEqual({ input: '^w/', entities: [], cursor: 3 });
		const code = ask('a ^c/main');
		const applied = applyMentionToInput('a ^c/main', [], code.suggestions[0], code.tokenStart, 9);
		expect(applied).toEqual({ input: 'a ^c/#app/src/#1/@main.ts ', entities: [], cursor: 26 });
		expect(ask(applied.input.trimEnd()).show).toBe(false);
	});
	test('forum text gets a short link when it is clear, else the address', () => {
		const write = (text: string) => referenceText(ask(text).suggestions[0], 'https://wabi.test/');
		expect(write('^w/new')).toBe('^w/new-guide ');
		page('page_4', 'New guide', 'new-guide', 3);
		expect(write('^w/new')).toMatch(/^\[New guide\]\(https:\/\/wabi\.test\/c\/ch_a\?ref=wiki_page%3Apage_\d\) $/);
		expect(write('^c/main')).toBe('[src/#1/@main.ts](https://wabi.test/?wabiNav=lore_file&channelId=ch_c&path=src%2F%231%2F%40main.ts) ');
	});
});
