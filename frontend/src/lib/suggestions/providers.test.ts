import { describe, expect, test } from 'bun:test';
import { chatProviders, complete, privateChatProviders, proseProviders, searchCompletions, type CompletionContext } from './providers';
import { parseSearchQuery } from '../components/chat/searchFilter';
import { pickerPlacement } from './placement';
import { popupPlacement, revealOption, suggestionKey } from './navigation';
import { bundledStickers } from '../stickers/catalog';
import { detectMessageKind } from '../components/chat/messageSend';
import { gridKey, gridWindow, gridSections, visibleGrid, verticalCell, gridRow } from './grid';
import { ranked, matchRank, valueMatches } from './matching';
import { initI18n } from '../i18n';

initI18n();

const request = (before: string): CompletionContext => ({
	before, catalog: [], hint: () => '',
	mentions: () => ({ tokenStart: before.lastIndexOf('@'), suggestions: [
		{ key: '1', label: 'Mira', value: 'Mira', kind: 'user' }
	] })
});

describe('shared prose adapters', () => {
	test('command names and aliases only at the start of chat', () => {
		expect(complete(request('/h'), chatProviders)?.items[0].label).toBe('/help');
		expect(complete(request('/help'), chatProviders)?.items[0].insert).toBe('/help ');
		for (const input of ['say /he', '/help arg', 'https://example.com/']) expect(complete(request(input), chatProviders)).toBeNull();
		expect(complete(request('/h'), proseProviders)).toBeNull();
	});

	test('a picked command runs by itself only when nothing stands behind the caret', () => {
		const map = (atEnd: boolean) => complete({ ...request('/map'), atEnd }, chatProviders)?.items.find((row) => row.key === 'map');
		expect(map(true)).toMatchObject({ insert: '/map', runs: true });
		expect(map(false)).toMatchObject({ insert: '/map ', runs: false });
	});

	test('a private chat has no search of its own, so its list does not offer one', () => {
		const names = (providers: typeof chatProviders) => complete({ ...request('/'), atEnd: true }, providers)?.items.map((row) => row.key) ?? [];
		expect(names(chatProviders)).toContain('search');
		expect(names(privateChatProviders)).toEqual(names(chatProviders).filter((name) => name !== 'search'));
		expect(complete(request('hi :sob'), privateChatProviders)?.items[0].insert).toBe('😭 ');
	});

	test('commands of the bots here stand under those of Wabi, with whose they are, and never in a private chat', () => {
		const botCommands = [{ name: 'help-me', description: 'asks for help', botUserId: 7, botName: 'dice', picture: null, typed: '/help-me' }];
		const rows = complete({ ...request('/he'), atEnd: true, botCommands }, chatProviders)!.items;
		expect(rows[0].label).toBe('/help');
		expect(rows.at(-1)).toMatchObject({ label: '/help-me', detail: 'asks for help', hint: 'dice', insert: '/help-me ', bot: { name: 'dice', picture: null } });
		expect(rows.at(-1)!.runs).toBeUndefined();
	});

	test('/poll stands in the list, runs when picked, and keeps its place beside a bot that has one close to it', () => {
		const botCommands = [{ name: 'pong', description: 'plays', botUserId: 7, botName: 'poll', picture: null, typed: '/pong' }];
		const rows = complete({ ...request('/po'), atEnd: true, botCommands }, chatProviders)!.items;
		expect(rows.map(({ label }) => label)).toEqual(['/poll', '/pong']);
		expect(rows[0]).toMatchObject({ insert: '/poll', runs: true });
		expect(complete({ ...request('/poll'), atEnd: true, botCommands }, privateChatProviders)!.items.map(({ label }) => label)).toEqual(['/poll']);
	});

	test('providers preserve the UTF-16 replacement interval and caller metadata', () => {
		const result = complete(request('🐾 hi :sob'), proseProviders);
		expect(result?.start).toBe('🐾 hi '.length);
		expect(result?.items[0]).toMatchObject({ label: ':sob:', insert: '😭 ' });
		expect(complete(request('(@mi'), proseProviders)?.items[0].mention?.value).toBe('Mira');
	});

	test('no suggestions inside code, URLs, times or addresses', () => {
		for (const before of ['value@example', 'http://a:jo', '9:30', 'file#abc', '` :joy', '```text\n@mi', '~~~\n:joy', '\\:jo']) {
			expect(complete(request(before), chatProviders), before).toBeNull();
		}
		expect(complete(request('```\n:joy\n```\n:jo'), chatProviders)?.items[0].insert).toBe('😂 ');
	});

	test('an exact match wins before slicing', () => {
		const names = [...Array.from({ length: 100 }, (_, i) => 'cat' + i), 'bobcat', 'cat'];
		expect(ranked(names, name => matchRank('cat', [name]), 2)).toEqual(['cat', 'cat0']);
	});

	test('a standalone sticker is explicit, deduplicated and keeps standard names inline', () => {
		const [tea] = bundledStickers;
		const custom = (name: string) => ({ ...tea, id: 'custom_' + name, name, url: '/uploads/' + name + '.webp', isCustom: true });
		const catalog = [custom('pals_tea'), custom('joy'), custom('joystick_x'), ...bundledStickers];
		const rows = (before: string, atEnd = true) => complete({ ...request(before), catalog, atEnd }, chatProviders)?.items ?? [];
		const selected = rows(':pals_tea');
		expect(selected.filter(row => row.label === ':sticker/pals_tea:')).toHaveLength(1);
		expect(detectMessageKind(selected[0].insert, catalog)).toMatchObject({ emojiUrl: tea.url });
		expect(selected[1].insert).toBe(':sticker/custom/pals_tea: ');
		expect(detectMessageKind(selected[1].insert, catalog)).toMatchObject({ emojiUrl: '/uploads/pals_tea.webp' });
		expect(detectMessageKind(selected[1].insert, bundledStickers)).toEqual({ type: 'text' });
		expect(rows(':sticker/custom/pals_te')[0].insert).toBe(selected[1].insert);
		expect(rows(':joy')[0].insert).toBe('😂 ');
		expect(rows(':sticker/joy')[0].insert).toBe(':sticker/joy: ');
		expect(detectMessageKind(rows(':sticker/joy')[0].insert, catalog)).toMatchObject({ emojiUrl: '/uploads/joy.webp' });
		expect(rows(':sticker/in_hot_water')[0].insert).toBe(':sticker/pals_tea: ');
		expect(rows(':pals_tea', false)).toHaveLength(0);
		expect(rows('text :pals_tea')).toHaveLength(0);
		expect(complete({ ...request(':sticker/joy'), catalog, atEnd: true }, proseProviders)).toBeNull();
	});

	test('values are distinct and the last exact match leaves Enter with the form', () => {
		expect(valueMatches('fi', ['fifth', 'first', 'fish', 'first', 'FI'], 2)).toEqual(['FI', 'fifth']);
		expect(valueMatches('cat', ['cat', 'cat'], 10)).toEqual([]);
		expect(valueMatches('oo', ['', 'foo', 'ooops'], 8)).toEqual(['ooops', 'foo']);
	});

	test('search escapes names and round-trips its own operators', () => {
		const people = () => ['Ren Taylor', 'Ren', 'Ren', 'I say "hi"', 'A\\B'];
		expect(searchCompletions('by:rEn', people)?.items.map(item => item.label)).toEqual(['by:Ren', 'by:Ren Taylor']);
		for (const name of new Set(people())) {
			const choice = searchCompletions('find by:', people)!.items.find(item => item.label === 'by:' + name)!;
			expect(parseSearchQuery('find ' + choice.insert + 'has:gif')).toEqual({ byUser: name, text: 'find', hasTypes: ['gif'] });
		}
		expect(searchCompletions('phone h', people)?.items[0]).toMatchObject({ insert: 'has:', again: true });
		expect(searchCompletions('has:vi', people)?.items[0].insert).toBe('has:video ');
		expect(searchCompletions('somebody:', people)).toBeNull();
	});
});

const key = (key: string, extra: Partial<KeyboardEvent> = {}) => ({ key, ...extra } as KeyboardEvent);
describe('one keyboard and placement policy', () => {
	test('wrapped arrows, page steps, dismissal and optional Tab', () => {
		expect(suggestionKey(key('ArrowUp'), 9, 0)).toEqual({ move: 8 });
		expect(suggestionKey(key('ArrowDown'), 9, 8)).toEqual({ move: 0 });
		expect(suggestionKey(key('PageDown'), 9, 1)).toEqual({ move: 7 });
		expect(suggestionKey(key('PageUp'), 9, 3)).toEqual({ move: 0 });
		expect(suggestionKey(key('Escape'), 0, -1)).toBe('close');
		expect(suggestionKey(key('Enter'), 0, -1)).toBeNull();
		expect(suggestionKey(key('Tab'), 1, 0)).toBe('accept');
		expect(suggestionKey(key('Tab'), 1, 0, false)).toBeNull();
	});

	test('modified, consumed and composition keys pass through to the host', () => {
		for (const mod of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }, { shiftKey: true }, { isComposing: true }, { keyCode: 229 }, { defaultPrevented: true }]) {
			for (const name of ['ArrowUp', 'ArrowLeft', 'Enter', 'Escape', 'Tab']) {
				expect(suggestionKey(key(name, mod), 9, 0)).toBeNull();
				expect(gridKey(key(name, mod), 8, 0, 3, false)).toBeNull();
			}
		}
	});

	test('list placement stays inside a panned phone viewport and flips above a keyboard', () => {
		const rect = { left: 350, width: 420, top: 300, bottom: 338 };
		const viewport = { top: 30, left: 70, width: 320, height: 364 };
		expect(popupPlacement(rect, viewport)).toEqual({ down: false, edge: 292, left: 78, width: 304, height: 254 });
		expect(popupPlacement({ ...rect, top: 35, bottom: 85 }, viewport).down).toBe(true);
	});

	test('only the list scrolls', () => {
		const el = (top: number, bottom: number) => ({ scrollTop: 100, getBoundingClientRect: () => ({ top, bottom }) } as HTMLElement);
		const list = el(20, 180);
		revealOption(list, el(18, 62));
		expect(list.scrollTop).toBe(94);
		revealOption(list, el(160, 204));
		expect(list.scrollTop).toBe(122);
	});

	test('a section beginning after a partial row has a reachable header and first item', () => {
		const groups = ['community', 'faces', 'flags'].map((id, i) => ({ id, count: [10001, 5, 29][i], label: id }));
		const sections = gridSections(groups, 10035, 8);
		expect(sections[1].top).toBe(Math.ceil(10001 / 8) + 1);
		expect(gridRow(sections, 10006, 8)).toBe(sections[2].top + 1);
		expect(verticalCell(sections, 10000, 8, 1)).toBe(10001);
		expect(verticalCell(sections, 10005, 8, 1)).toBe(10010);
		expect(verticalCell(sections, 10011, 8, -1)).toBe(10005);
		const view = visibleGrid(sections, 8, 50, sections[2].top * 50, 150);
		expect(view.entries.some(row => row.header && row.section.id === 'flags')).toBe(true);
		expect(view.entries.at(-1)?.at).toBe(10034);
		expect(view.entries.length).toBeLessThanOrEqual(64);
		expect(new Set(view.entries.map(row => row.key)).size).toBe(view.entries.length);
	});

	test('windowing bounds DOM growth at both ends and exposes the last incomplete row', () => {
		const start = gridWindow(10001, 8, 50, 0, 290);
		const end = gridWindow(10001, 8, 50, 100000, 290);
		expect(start.start).toBe(0);
		expect(start.end).toBeLessThan(100);
		expect(end.end).toBe(10001);
		expect(end.end - end.start).toBeLessThan(100);
		expect(end.before + Math.ceil((end.end - end.start) / 8) * 50).toBe(Math.ceil(10001 / 8) * 50);
		expect(gridKey(key('ArrowDown'), 10001, 9999, 8, false)).toEqual({ move: 10000 });
		expect(gridKey(key('ArrowRight'), 10001, 0, 8, true)).toBeNull();
	});
});

test('picker fits a short or zoomed visual viewport without covering a draft when space allows', () => {
	for (const screen of [
		{ left: 0, top: 0, width: 320, height: 568 },
		{ left: 60, top: 114, width: 316, height: 230 },
		{ left: 0, top: 0, width: 1400, height: 900 }
	]) {
		const anchor = { top: screen.top + screen.height - 192, right: screen.left + screen.width - 12 };
		const box = pickerPlacement(anchor, screen);
		expect(box.top).toBeGreaterThanOrEqual(screen.top + 8);
		expect(box.left).toBeGreaterThanOrEqual(screen.left + 8);
		expect(box.top + box.height).toBeLessThanOrEqual(screen.height + screen.top - 8);
		expect(box.left + box.width).toBeLessThanOrEqual(screen.width + screen.left - 8);
		if (screen.height >= 568) expect(box.top + box.height).toBeLessThanOrEqual(anchor.top - 8);
	}
});
