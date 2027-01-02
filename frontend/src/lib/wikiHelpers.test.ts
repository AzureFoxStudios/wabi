import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import {
	buildWikiTree,
	canDeleteWikiPage,
	wikiChildPages,
	wikiRevisionCaption,
	extractWikiHeadings,
	formatWikiCitationMarkdown,
	getWikiBreadcrumbs,
	getWikiCitation,
	insertWikiMarkdown,
	searchWikiPages,
	wikiHighlights,
	wikiDate,
	slugifyWikiTitle,
	drawWikiLinks,
	mapWikiLinks,
	wikiBacklinks,
	wikiLead,
	wikiLinkIndex,
	wikiLinkTitles,
	wikiNeighbours,
	wikiParentOptions,
	wikiReadingOrder,
	wikiWantedPages,
} from './wikiHelpers';
import { COVER } from './hiddenWords';
import type { WikiPage } from './wikiStore';
import { afterWikiEdit, sourceMarkdown, wikiChanges, wikiSourceUrl } from './wikiEvidence';
import {
	buildWikiOutline,
	currentSectionIndex,
	flattenOutline,
	hangsMarkers,
	headingAnchorIds,
	outlinePlace,
	paneHasMargin,
	shouldOpenOnlyPage,
	showsOutline,
	treeColumnShown,
	wikiVersionNote,
} from './wikiReading';

function page(overrides: Partial<WikiPage> = {}): WikiPage {
	return {
		pageId: 'page-1',
		channelId: 'wiki-1',
		title: 'Home',
		body: 'Welcome to the wiki.',
		authorUserId: 1,
		createdAtMicros: 1_700_000_000_000,
		updatedAtMicros: 1_700_000_000_000,
		isDeleted: false,
		parentPageId: '',
		slug: '',
		orderIndex: 0,
		...overrides,
	};
}

describe('wiki helpers', () => {
	test('builds a stable nested tree and excludes deleted pages', () => {
		const roots = buildWikiTree([
			page({ pageId: 'child', title: 'Child', parentPageId: 'root', orderIndex: 2 }),
			page({ pageId: 'root', title: 'Root', orderIndex: 1 }),
			page({ pageId: 'deleted', title: 'Deleted', isDeleted: true }),
			page({ pageId: 'child-early', title: 'Early', parentPageId: 'root', orderIndex: 1 }),
		]);

		expect(roots.map((node) => node.page.pageId)).toEqual(['root']);
		expect(roots[0].children.map((node) => node.page.title)).toEqual(['Early', 'Child']);
	});

	test('returns breadcrumbs and stops safely on a cyclic parent chain', () => {
		const pages = [
			page({ pageId: 'a', title: 'A', parentPageId: 'b' }),
			page({ pageId: 'b', title: 'B', parentPageId: 'a' }),
		];

		expect(getWikiBreadcrumbs(pages, 'a')).toEqual([
			{ pageId: 'b', title: 'B' },
			{ pageId: 'a', title: 'A' },
		]);
	});

	test('creates readable slugs and stable citations', () => {
		expect(slugifyWikiTitle('  Café & Design  ')).toBe('cafe-design');
		const citation = getWikiCitation('https://wabi.example/', 'wiki channel', page({ slug: 'home', updatedAtMicros: 1_700_000_000_000 }));
		expect(citation.url).toBe('https://wabi.example/?wabiNav=wiki_page&channelId=wiki+channel&pageId=page-1');
		expect(formatWikiCitationMarkdown(citation)).toContain('https://wabi.example/?wabiNav=wiki_page&channelId=wiki+channel&pageId=page-1');
	});

	test('extracts duplicate-safe headings', () => {
		expect(extractWikiHeadings('# Intro\n\n## Details\n### Details\n')).toEqual([
		{ id: 'intro', level: 1, text: 'Intro' },
		{ id: 'details', level: 2, text: 'Details' },
		{ id: 'details-2', level: 3, text: 'Details' },
	]);
	});

	test('searches active pages and returns an excerpt', () => {
		const results = searchWikiPages([
			page({ pageId: 'match', title: 'Deployment', body: 'Deploy the server safely.' }),
			page({ pageId: 'deleted', title: 'Deployment', body: 'Deploy', isDeleted: true }),
		], 'safely');
		expect(results).toHaveLength(1);
		expect(results[0].page.pageId).toBe('match');
		expect(results[0].excerpt).toContain('safely');
	});

	test('inserts markdown at the selected range', () => {
		expect(insertWikiMarkdown('hello world', 6, 11, '**world**')).toEqual({
		value: 'hello **world**',
		selectionStart: 6,
		selectionEnd: 15,
	});
	});
});

describe('finding the way through a wiki', () => {
	const at = (pageId: string, parentPageId = '', more: Partial<WikiPage> = {}) => page({ pageId, title: pageId.toUpperCase(), parentPageId, body: '', ...more });
	const guide = [at('b', '', { orderIndex: 2 }), at('a', '', { orderIndex: 1 }), at('a2', 'a', { orderIndex: 2 }), at('a1', 'a', { orderIndex: 1 }), at('a1x', 'a1'), at('gone', 'a', { isDeleted: true })];
	const ids = (pages: WikiPage[]) => pages.map((one) => one.pageId);

	test('reading order is the order of the tree, and previous and next follow it', () => {
		expect(ids(wikiReadingOrder(guide))).toEqual(['a', 'a1', 'a1x', 'a2', 'b']);
		expect(wikiNeighbours(guide, 'a1x').previous?.pageId).toBe('a1');
		expect(wikiNeighbours(guide, 'a1x').next?.pageId).toBe('a2');
		expect(wikiNeighbours(guide, 'a').previous).toBeNull();
		expect(wikiNeighbours(guide, 'b').next).toBeNull();
		expect(wikiNeighbours(guide, 'gone')).toEqual({ previous: null, next: null });
	});

	test('pages filed under each other stay in the tree, with what is under them', () => {
		const circle = [at('x', 'y'), at('y', 'z'), at('z', 'x'), at('under', 'y'), at('own', 'own'), at('a')];
		expect(ids(wikiReadingOrder(circle)).sort()).toEqual(['a', 'own', 'under', 'x', 'y', 'z']);
		expect(ids(buildWikiTree(circle).map((node) => node.page))).toEqual(['a', 'own', 'y']);
	});

	test('a page can be filed anywhere but under itself or its own pages', () => {
		expect(wikiParentOptions(guide, 'Top level').map((option) => option.value)).toEqual(['', 'a', 'a1', 'a1x', 'a2', 'b']);
		expect(wikiParentOptions(guide, 'Top level')[3]).toEqual({ value: 'a1x', label: 'A1X', depth: 2 });
		expect(wikiParentOptions(guide, 'Top level', 'a').map((option) => option.value)).toEqual(['', 'b']);
		expect(wikiParentOptions(guide, 'Top level', 'a1').map((option) => option.value)).toEqual(['', 'a', 'a2', 'b']);
	});

	test('links are read outside code only', () => {
		const body = 'See [[Opening]] and [[closing | the evening]].\n\n`[[not this]]`\n\n```\n[[nor this]]\n```\n\n[[opening]]';
		expect(wikiLinkTitles(body)).toEqual(['Opening', 'closing']);
		expect(mapWikiLinks(body, (title, label) => `<${label ?? title}>`)).toContain('See <Opening> and <the evening>.\n\n`[[not this]]`');
	});

	test('a link between hidden marks is told nowhere else, and its words are covered where they stand', () => {
		const body = 'See [[Opening]], ||ask [[Rose]]|| or [[Lamp|the ||key||]].';
		expect(wikiLinkTitles(body)).toEqual(['Opening', 'Lamp']);
		expect(wikiWantedPages([at('home', '', { body })]).map((one) => one.title)).toEqual(['Opening', 'Lamp']);
		expect(wikiBacklinks([at('home', '', { body }), at('rose')], 'rose')).toEqual([]);
		expect(wikiLead('||Rose|| did it.\n\nThe rest.')).toBe('••• did it. The rest.');
		const link = (title: string, words: string) => `<a href="#${title}">${words}</a>`;
		expect(drawWikiLinks('[[Lamp|the ||<key>||]] and [[A & B]]', (staged) => `<p>${staged}</p>`, link)).toBe(`<p><a href="#Lamp">the ${COVER}&lt;key&gt;</span></a> and <a href="#A & B">A &amp; B</a></p>`);
	});

	test('a link in the words of another link is words, and in a tag it stays as it was written', () => {
		const link = (title: string, words: string) => `<a href="#${title}">${words}</a>`;
		const around = (staged: string) => `<a href="https://a.example" title="1 > 0, ${staged}">${COVER}see ${staged}</span></a> ${staged}`;
		expect(drawWikiLinks('[[Lamp|the ||key||]]', around, link)).toBe(
			`<a href="https://a.example" title="1 > 0, [[Lamp|the •••]]">${COVER}see the ${COVER}key</span></span></a> <a href="#Lamp">the ${COVER}key</span></a>`);
		// Somebody who writes such a word in a page keeps it.
		expect(drawWikiLinks('wabiwikilinkx7x', (staged) => `<p title="${staged}">${staged}</p>`, link)).toBe('<p title="wabiwikilinkx7x">wabiwikilinkx7x</p>');
		expect(drawWikiLinks('[[Lamp]] wabiwikilinkx0x', (staged) => staged, link)).toBe('<a href="#Lamp">Lamp</a> wabiwikilinkx0x');
	});

	test('a link finds its page by title, slug or words, and never a page in another script', () => {
		const pages = [at('cafe', '', { title: 'Café & Design' }), at('old', '', { title: 'New name', slug: 'old-name' }), at('th', '', { title: 'ปิดร้าน' }), at('smile', '', { title: '🙂' })];
		const find = wikiLinkIndex(pages);
		expect(find(' café & design ')?.pageId).toBe('cafe');
		expect(find('Cafe Design')?.pageId).toBe('cafe');
		expect(find('old-name')?.pageId).toBe('old');
		expect(find('ปิดร้าน')?.pageId).toBe('th');
		// These once all became the empty slug, so every such link opened the first Thai page.
		expect(find('เปิดร้าน')).toBeUndefined();
		expect(find('ปืดร้าน')).toBeUndefined();
		expect(find('🎉')).toBeUndefined();
		expect(find('🙂')?.pageId).toBe('smile');
	});

	test('pages that link here, and titles nobody has written yet', () => {
		const pages = [
			at('home', '', { body: '[[Second]] and [[Holidays]] and [[Prices]]', orderIndex: 1 }),
			at('second', '', { body: 'Back to [[home]]. [[holidays]] matter. `[[Code]]`', orderIndex: 2 }),
			at('third', '', { body: '[[Gone]]', orderIndex: 3 }),
			at('gone', '', { body: '[[home]]', isDeleted: true }),
		];
		expect(ids(wikiBacklinks(pages, 'home'))).toEqual(['second']);
		expect(ids(wikiBacklinks(pages, 'second'))).toEqual(['home']);
		expect(wikiWantedPages(pages).map((one) => [one.title, ids(one.from)])).toEqual([['Holidays', ['home', 'second']], ['Prices', ['home']], ['Gone', ['third']]]);
	});

	test('the first words of a page leave out headings, code and tables', () => {
		expect(wikiLead('# Opening\n\n```sh\nrun me\n```\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\nThe **first** person in [[Shop|the shop]] turns the sign.')).toBe('The first person in the shop turns the sign.');
		expect(wikiLead('# Only a heading')).toBe('');
		expect(wikiLead('word '.repeat(80), 40).length).toBeLessThanOrEqual(40);
	});
});

// Contract: design spec §8.7 (wiki: tree, article 720, ON THIS PAGE outline at >=1100 stage)
// and critiques forum-wiki#3, #5, #10, #17.
describe('wiki reading', () => {
	const heading = (id: string, level: number, text = id) => ({ id, level, text });

	test('the outline keeps two tiers from the shallowest heading on the page', () => {
		const outline = buildWikiOutline([
			heading('intro', 1, 'A place to make things together'),
			heading('guide', 2, 'Our field guide'),
			heading('deep', 3, 'Too deep for the outline'),
			heading('rhythm', 2, 'Weekly rhythm'),
		]);
		expect(outline.map((entry) => entry.text)).toEqual(['A place to make things together']);
		expect(outline[0].children.map((entry) => entry.text)).toEqual(['Our field guide', 'Weekly rhythm']);
		expect(flattenOutline(outline).map((entry) => entry.id)).toEqual(['intro', 'guide', 'rhythm']);
	});

	test('a page that starts at ## lists ## and ###; a lone deeper heading is not dropped', () => {
		const outline = buildWikiOutline([heading('lead', 3), heading('a', 2), heading('a1', 3), heading('b', 2)]);
		expect(outline.map((entry) => entry.id)).toEqual(['lead', 'a', 'b']);
		expect(outline[1].children.map((entry) => entry.id)).toEqual(['a1']);
	});

	test('the outline shows from two sections up', () => {
		expect(showsOutline(buildWikiOutline([heading('only', 2)]))).toBe(false);
		expect(showsOutline(buildWikiOutline([heading('a', 2), heading('b', 2)]))).toBe(true);
		expect(showsOutline(buildWikiOutline([heading('blank', 2, '  ')]))).toBe(false);
	});

	test('ON THIS PAGE has exactly one place for each width', () => {
		// 1536 with People unpinned: a 1228px stage leaves a 958px pane beside the tree.
		expect(outlinePlace(958, true)).toBe('margin');
		// A 1100px stage leaves about 858px: the margin would squeeze the article under 600px,
		// so the outline sits under the tree and the article keeps its 720 column.
		expect(outlinePlace(858, true)).toBe('side');
		// 1536 with People pinned (the acceptance capture): a 632px pane.
		expect(outlinePlace(632, true)).toBe('side');
		expect(outlinePlace(632, false)).toBe('inline');
		expect(outlinePlace(1536, false)).toBe('margin');
		expect(treeColumnShown(852, false)).toBe(true);
		expect(treeColumnShown(720, false)).toBe(true);
		expect(treeColumnShown(700, false)).toBe(false);
		expect(treeColumnShown(1200, true)).toBe(false);
		// The open history takes the tree's place until there is room for three columns.
		expect(treeColumnShown(852, false, true)).toBe(false);
		expect(treeColumnShown(1000, false, true)).toBe(true);
	});

	test('the margin column only exists where the article keeps 600px beside it', () => {
		// 600 article + 40 gap + 200 outline + two 32px gutters.
		expect(paneHasMargin(903)).toBe(false);
		expect(paneHasMargin(904)).toBe(true);
		// In a 958px pane the grid gives the article 958 - 64 - 40 - 240 = 614px: never under 600.
	});

	test('heading markers hang only where the column has 48px of free page beside it', () => {
		expect(hangsMarkers(632)).toBe(false);
		expect(hangsMarkers(816)).toBe(true);
		// The margin column puts the block at 1000px, so a 958px pane has no room to hang.
		expect(hangsMarkers(958)).toBe(false);
		expect(hangsMarkers(1096)).toBe(true);
	});

	test('the current section is the last heading that reached the reading line', () => {
		expect(currentSectionIndex([], 96)).toBe(-1);
		expect(currentSectionIndex([300, 600], 96)).toBe(0);
		expect(currentSectionIndex([-400, 40, 600], 96)).toBe(1);
		expect(currentSectionIndex([-900, -500, -100], 96)).toBe(2);
	});

	test('version words are true: no "0 revisions", one edit per revision', () => {
		expect(wikiVersionNote(0)).toBe('Original version');
		expect(wikiVersionNote(1)).toBe('Edited once');
		expect(wikiVersionNote(4)).toBe('Edited 4 times');
	});

	test('a wiki with one page opens it once, never over a draft or a chosen page', () => {
		const base = { pageCount: 1, selectedPageId: null, composing: false, alreadyDecided: false };
		expect(shouldOpenOnlyPage(base)).toBe(true);
		expect(shouldOpenOnlyPage({ ...base, pageCount: 2 })).toBe(false);
		expect(shouldOpenOnlyPage({ ...base, selectedPageId: 'p' })).toBe(false);
		expect(shouldOpenOnlyPage({ ...base, composing: true })).toBe(false);
		expect(shouldOpenOnlyPage({ ...base, alreadyDecided: true })).toBe(false);
	});

	test('heading anchors are unique per page and per mounted wiki', () => {
		expect(headingAnchorIds(['Weekly rhythm', 'Weekly rhythm', 'Café', '!!'], 'wiki-panel')).toEqual([
			'wiki-panel-weekly-rhythm',
			'wiki-panel-weekly-rhythm-2',
			'wiki-panel-cafe',
			'wiki-panel-section',
		]);
	});

	test('a heading titled like a numbered repeat never collides with the repeat (keyed outline)', () => {
		const ids = headingAnchorIds(['Weekly rhythm', 'Weekly rhythm', 'Weekly rhythm 2', 'Weekly rhythm 2'], 'p');
		expect(new Set(ids).size).toBe(ids.length);
		expect(ids).toEqual(['p-weekly-rhythm', 'p-weekly-rhythm-2', 'p-weekly-rhythm-2-2', 'p-weekly-rhythm-2-3']);
		const reversed = headingAnchorIds(['Weekly rhythm 2', 'Weekly rhythm', 'Weekly rhythm'], 'p');
		expect(new Set(reversed).size).toBe(3);
	});
});

describe('deleting a wiki page', () => {
	const by = (authorUserId: number) => page({ authorUserId });
	const viewer = (dbUserId: number, highestRole: string) => ({ dbUserId, highestRole });

	test('the author may, in every kind of room, guests and Announcement rooms included', () => {
		for (const type of ['wiki', 'announcement', 'dm', 'group']) expect(canDeleteWikiPage(viewer(7, 'member'), by(7), 'member', type)).toBe(true);
		expect(canDeleteWikiPage(viewer(9, 'guest'), by(9), 'guest', 'wiki')).toBe(true);
	});
	test('others may only from moderator up, and only over a lower rank', () => {
		expect(canDeleteWikiPage(viewer(8, 'member'), by(7), 'member', 'wiki')).toBe(false);
		expect(canDeleteWikiPage(viewer(8, 'guest'), by(7), 'member', 'wiki')).toBe(false);
		expect(canDeleteWikiPage(viewer(8, 'mod'), by(7), 'member', 'wiki')).toBe(true);
		expect(canDeleteWikiPage(viewer(8, 'mod'), by(7), 'mod', 'wiki')).toBe(false);
		expect(canDeleteWikiPage(viewer(8, 'mod'), by(7), 'owner', 'wiki')).toBe(false);
		expect(canDeleteWikiPage(viewer(8, 'admin'), by(7), 'admin', 'wiki')).toBe(false);
		expect(canDeleteWikiPage(viewer(8, 'owner'), by(7), 'admin', 'wiki')).toBe(true);
	});
	test('staff rank does not reach private conversations', () => {
		for (const type of ['dm', 'group']) expect(canDeleteWikiPage(viewer(8, 'owner'), by(7), 'member', type)).toBe(false);
	});
	test('nobody signed in may not', () => {
		expect(canDeleteWikiPage(null, by(0), null, 'wiki')).toBe(false);
	});
	test('sub-pages of a deleted page stay and stand at the top level', () => {
		const pages = [page({ pageId: 'root' }), page({ pageId: 'child', parentPageId: 'root' }), page({ pageId: 'grandchild', parentPageId: 'child' })];
		expect(wikiChildPages(pages, 'root').map((entry) => entry.pageId)).toEqual(['child']);
		const after = buildWikiTree(pages.filter((entry) => entry.pageId !== 'root'));
		expect(after.map((node) => node.page.pageId)).toEqual(['child']);
		expect(after[0].children.map((node) => node.page.pageId)).toEqual(['grandchild']);
	});
	test('the page menu has it, behind a confirmation', () => {
		const source = readFileSync(join(import.meta.dir, 'components', 'WikiChannel.svelte'), 'utf8');
		const handler = source.slice(source.indexOf('async function handleDeletePage'), source.indexOf('$: openPageThing'));
		expect(handler.indexOf('await confirmAction(')).toBeGreaterThan(-1);
		expect(handler.indexOf('await confirmAction(')).toBeLessThan(handler.indexOf('await deleteWikiPage('));
		expect(source).toMatch(/remove: mayDelete\(page\) \? \{[^}]*asks: 'itself', run: \(\) => handleDeletePage\(page\)/);
		expect(source).toContain('openedThing(pageThing(selectedPage');
	});
});

describe('history rows name the edit, not the author of the text before it', () => {
	const texts = Object.fromEntries(['en', 'es', 'th'].map((locale) => [locale, JSON.parse(readFileSync(join(import.meta.dir, `i18n/locales/${locale}.json`), 'utf8')).wiki]));
	const say = (locale: string) => (key: string, { values }: { values: Record<string, string | number> }) =>
		String(texts[locale][key.replace('wiki.', '')]).replace(/\{(\w+)\}/g, (_, name) => String(values[name]));
	const caption = (locale: string, editorUserId: number) =>
		wikiRevisionCaption({ editorUserId, createdAtMicros: 7 }, (id) => (id === 9 ? 'helper-bot' : undefined), (micros) => `T${micros}`, say(locale));

	test('the name and the time belong to the edit, and the kept text is the one before it', () => {
		expect(caption('en', 9)).toEqual({ who: 'Edited by helper-bot', when: 'Edited T7', banner: 'Before the edit on T7' });
		expect(caption('en', 8).who).toBe('Edited by User #8');
		for (const locale of ['es', 'th']) {
			const { who, when, banner } = caption(locale, 9);
			expect(who).toContain('helper-bot');
			for (const text of [when, banner]) expect(text).toContain('T7');
			expect(who).not.toContain('Edited by');
		}
	});
});

describe('wiki research', () => {
	test('moving a page offers unambiguous paths outside its branch', () => {
		const pages = [
			page({pageId:'a',title:'Team'}), page({pageId:'b',title:'Reports',parentPageId:'a'}),
			page({pageId:'c',title:'Meetings',parentPageId:'a'}), page({pageId:'d',title:'Reports',parentPageId:'c'})
		];
		expect(wikiParentOptions(pages, 'Top level', 'c').slice(1)).toEqual([{value:'a',label:'Team',depth:0},{value:'b',label:'Team › Reports',depth:1}]);
	});
	test('a passage shows the link label without Markdown punctuation or its destination', () => {
		const [result] = searchWikiPages([page({ body: '## Animals\nSee [stray cats](https://example.org/) and [[Dogs]].' })], 'cats');
		expect(result.excerpt).toBe('Animals See stray cats and Dogs.');
	});
	test('search shows a table as words and never what a spoiler hides', () => {
		const body = '| Change | Paper |\n|---|---|\n| Fewer sheets | Credit note |\n\nThe butler ||did it with the candlestick||.';
		const excerpt = (query: string) => searchWikiPages([page({ title: 'Bills', body })], query)[0].excerpt;
		expect(excerpt('credit')).toBe('Change Paper Fewer sheets Credit note The butler •••.');
		// The page is found, and the result does not say why.
		expect(excerpt('candlestick')).toBe('Change Paper Fewer sheets Credit note The butler…');
		expect(excerpt('butler')).toContain('butler •••');
	});
	test('search shows the address when that is where the word is', () => {
		const [result] = searchWikiPages([page({ title: 'Bills', body: 'Ask [them](https://example.org/invoice).' })], 'invoice');
		expect(result.excerpt.slice(result.matchStart, result.matchEnd)).toBe('invoice');
	});
	test('keeps cyclic and orphaned imports reachable exactly once', () => {
		const tree = buildWikiTree([
			page({ pageId: 'a', parentPageId: 'b' }), page({ pageId: 'b', parentPageId: 'a' }),
			page({ pageId: 'c', parentPageId: 'absent' }), page({ pageId: 'd', parentPageId: 'd' })
		]);
		expect(tree).toHaveLength(3);
		expect(tree.flatMap(node => [node.page.pageId, ...node.children.map(n => n.page.pageId)]).sort()).toEqual(['a','b','c','d']);
	});
	test('ranks a title before a mention and finds words split between the title and body', () => {
		const results = searchWikiPages([
			page({ title: 'Overview', body: 'Read about paper planes.' }),
			page({ title: 'Planes', body: 'Fold the paper.' }),
			page({ title: 'Paper planes', body: 'Examples.' }),
			page({ title: 'Paper planes', isDeleted: true })
		], '  paper  PLANES  ');
		expect(results.map(r => r.page.title)).toEqual(['Paper planes','Overview','Planes']);
		expect(results[2].excerpt).toContain('paper');
		expect(wikiHighlights('x [.*] X', '[.*]')).toEqual([
			{ text: 'x ', hit: false }, { text: '[.*]', hit: true }, { text: ' X', hit: false }
		]);
	});
	test('handles both stored microseconds and millisecond input without losing dates', () => {
		expect(wikiDate(1_700_000_000_000_000)).toEqual(wikiDate(1_700_000_000_000));
		expect(wikiDate(0)).toBeNull();
	});
	test('never makes source links from credentials, invalid or executable addresses', () => {
		for (const value of ['https://name:password@example.com', 'javascript:alert(1)', '//site', 'https://e.test/a b', 'file:///a']) {
			expect(wikiSourceUrl(value)).toBeNull();
		}
		expect(sourceMarkdown('Link [1]', 'https://e.test/(a)')).toBe('[Link \\[1\\]](https://e.test/%28a%29)');
		expect(sourceMarkdown('', 'https://e.test')).toBe('[e.test](https://e.test/)');
	});
	test('compares the correct pair of versions even when a page is restored later', () => {
		const rows = ['A','B'].map((body, i) => ({...page({body}), revisionId: String(i), summary: '', editorUserId: i + 2}));
		const current = page({body:'A'});
		expect(afterWikiEdit(rows[0], rows, current)).toBe(rows[1]);
		expect(afterWikiEdit(rows[1], rows, current)).toBe(current);
		expect(wikiChanges('a\nb\nc\nd','a\nB\nc\ne').changes).toEqual([
			{kind:'removed', line:2, text:'b'}, {kind:'added', line:2, text:'B'},
			{kind:'removed', line:4, text:'d'}, {kind:'added', line:4, text:'e'}
		]);
		const huge = wikiChanges('x\n'.repeat(2000), 'y\n'.repeat(2000));
		expect(huge.limited).toBe(true);
		expect(huge.changes.length).toBeLessThanOrEqual(200);
	});
});

describe('links between pages, put into the finished text', () => {
	const link = (title: string, words: string) => `<a href="#${title}" class="wiki-link">${words}</a>`;

	test('stand where they were written', () => {
		expect(drawWikiLinks('See [[Plan|Plan & map]].', (staged) => `<p>${staged}</p>`, link)).toBe('<p>See <a href="#Plan" class="wiki-link">Plan &amp; map</a>.</p>');
	});

	test('in the address or the title of another link they stay words, and that link stays whole', () => {
		const around = (staged: string) => `<p><a href="https://a.example/${staged}" title="1 > 0 ${staged}">x</a></p>`;
		expect(drawWikiLinks('[[Plan|Plan & "map"]]', around, link))
			.toBe('<p><a href="https://a.example/[[Plan|Plan &amp; &quot;map&quot;]]" title="1 > 0 [[Plan|Plan &amp; &quot;map&quot;]]">x</a></p>');
	});
});
