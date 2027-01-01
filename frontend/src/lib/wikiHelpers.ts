import type { WikiPage } from './wikiStore';
import { clip, plainWords } from './forumPreview';
import { COVER, mapPieces, OURS, veiled } from './hiddenWords';
import { voiceModeratorOutranks } from './voiceModerationRank';

export interface WikiTreeNode {
	page: WikiPage;
	children: WikiTreeNode[];
}

export interface WikiBreadcrumb {
	pageId: string;
	title: string;
}

export interface WikiHeading {
	id: string;
	level: number;
	text: string;
}

export interface WikiSearchResult {
	page: WikiPage;
	excerpt: string;
	matchStart: number;
	matchEnd: number;
}

export interface WikiCitation {
	label: string;
	url: string;
}

function comparePages(a: WikiPage, b: WikiPage): number {
	return a.orderIndex - b.orderIndex || a.title.localeCompare(b.title) || a.pageId.localeCompare(b.pageId);
}

export function sortWikiPages(pages: WikiPage[]): WikiPage[] {
	return [...pages].filter((page) => !page.isDeleted).sort(comparePages);
}

export function buildWikiTree(pages: WikiPage[]): WikiTreeNode[] {
	const activePages = sortWikiPages(pages);
	const nodes = new Map(activePages.map((page) => [page.pageId, { page, children: [] as WikiTreeNode[] }]));
	const roots: WikiTreeNode[] = [];

	// A bad import can contain parent cycles, and so can two people who file two pages under each
	// other at the same moment. Cut one edge per loop so every page
	// remains reachable, without discarding the whole branch or recursing forever.
	const visited = new Set<string>();
	const cut = new Set<string>();
	for (const id of nodes.keys()) {
		const chain = new Set<string>();
		let at: string | undefined = id;
		while (at && nodes.has(at) && !visited.has(at)) {
			chain.add(at);
			visited.add(at);
			at = nodes.get(at)?.page.parentPageId;
		}
		if (at && chain.has(at)) cut.add(at);
	}
	for (const node of nodes.values()) {
		const parent = node.page.parentPageId && !cut.has(node.page.pageId) ? nodes.get(node.page.parentPageId) : undefined;
		if (parent) parent.children.push(node);
		else roots.push(node);
	}

	return roots;
}

/** Every page once, in the order the tree shows them: a page, then the pages under it. */
export function wikiReadingOrder(pages: WikiPage[]): WikiPage[] {
	const walk = (nodes: WikiTreeNode[]): WikiPage[] => nodes.flatMap((node) => [node.page, ...walk(node.children)]);
	return walk(buildWikiTree(pages));
}

/** The pages before and after this one in reading order. */
export function wikiNeighbours(pages: WikiPage[], pageId: string): { previous: WikiPage | null; next: WikiPage | null } {
	const order = wikiReadingOrder(pages);
	const at = order.findIndex((page) => page.pageId === pageId);
	return { previous: at > 0 ? order[at - 1] : null, next: at >= 0 ? (order[at + 1] ?? null) : null };
}

/**
 * Where a page can be filed: the top level (value ''), then every page, as deep as in the tree. A
 * title that more than one page has comes with the pages above it, so the choice says which one it is.
 * A page being moved cannot go under itself or under a page of its own.
 */
export function wikiParentOptions(pages: WikiPage[], topLevel: string, movingPageId?: string | null): { value: string; label: string; depth: number }[] {
	const titles = new Map<string, number>();
	for (const page of pages) if (!page.isDeleted) titles.set(page.title, (titles.get(page.title) ?? 0) + 1);
	const walk = (nodes: WikiTreeNode[], above: string[]): { value: string; label: string; depth: number }[] =>
		nodes.flatMap(({ page, children }) => (page.pageId === movingPageId ? [] : [
			{ value: page.pageId, label: titles.get(page.title) === 1 ? page.title : [...above, page.title].join(' › '), depth: above.length },
			...walk(children, [...above, page.title])
		]));
	return [{ value: '', label: topLevel, depth: 0 }, ...walk(buildWikiTree(pages), [])];
}

/**
 * A kept version holds the text from before an edit, with the account and the time of that edit. The
 * history lists the edits, so the name is who made that edit, never who wrote the kept text. `say` gives the words of a text key.
 */
export function wikiRevisionCaption(
	revision: { editorUserId: number; createdAtMicros: number },
	nameOf: (userId: number) => string | undefined,
	formatTime: (micros: number) => string,
	say: (key: string, options: { values: Record<string, string | number> }) => string
): { who: string; when: string; banner: string } {
	const name = nameOf(revision.editorUserId) || say('wiki.revision_user', { values: { id: revision.editorUserId } });
	const time = formatTime(revision.createdAtMicros);
	return {
		who: say('wiki.revision_replaced_by', { values: { name } }),
		when: say('wiki.revision_until', { values: { time } }),
		banner: say('wiki.revision_viewing', { values: { time } })
	};
}

/** Pages filed directly under this one. They are kept when it is deleted and then stand at the top level. */
export function wikiChildPages(pages: WikiPage[], pageId: string): WikiPage[] {
	return sortWikiPages(pages).filter((page) => page.parentPageId === pageId);
}

/**
 * Who the server lets delete a page: its author, anywhere they can take part; or a moderator, an
 * admin or the owner who ranks strictly above the author, outside DMs and groups. The "admins can
 * act on other admins" switch does not reach wiki pages. The server stays the authority.
 */
export function canDeleteWikiPage(
	viewer: { dbUserId?: number | null; highestRole?: string | null } | null | undefined,
	page: Pick<WikiPage, 'authorUserId'>,
	authorRole: string | null | undefined,
	channelType: string | null | undefined
): boolean {
	if (!viewer?.dbUserId) return false;
	if (viewer.dbUserId === page.authorUserId) return true;
	if (channelType === 'dm' || channelType === 'group') return false;
	return voiceModeratorOutranks(viewer.highestRole, authorRole);
}

export function getWikiBreadcrumbs(pages: WikiPage[], pageId: string): WikiBreadcrumb[] {
	const byId = new Map(pages.filter((page) => !page.isDeleted).map((page) => [page.pageId, page]));
	const breadcrumbs: WikiBreadcrumb[] = [];
	const seen = new Set<string>();
	let current = byId.get(pageId);

	while (current && !seen.has(current.pageId)) {
		seen.add(current.pageId);
		breadcrumbs.unshift({ pageId: current.pageId, title: current.title });
		current = current.parentPageId ? byId.get(current.parentPageId) : undefined;
	}

	return breadcrumbs;
}

export function slugifyWikiTitle(title: string): string {
	return title
		.normalize('NFKD')
		.replace(/[\u0300-\u036f]/g, '')
		.toLowerCase()
		.trim()
		.replace(/[^\p{Letter}\p{Number}]+/gu, '-')
		.replace(/^-+|-+$/g, '');
}

/** Runs `say` over every [[Title]] and [[Title|label]] in Markdown. Code, fenced or inline, stays as it is. */
export function mapWikiLinks(markdown: string, say: (title: string, label: string | undefined) => string): string {
	return markdown
		.split(/(```[\s\S]*?```|`[^`\n]*`)/g)
		.map((part, index) => (index % 2 === 1 ? part : part.replace(/\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g, (_match, title: string, label?: string) => say(title.trim(), label?.trim()))))
		.join('');
}

/** Text for a place between tags or in an attribute. */
export function escapeWikiText(value: string): string {
	return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** A tag as a cleaned page writes it, or the word that stands for a link. */
const TAG_OR_LINK = new RegExp(`</?([a-z][^\\s>]*)(?: [^\\s=>]+="[^"]*")*>|wabiwikilink${OURS}(\\d+)x`, 'gi');
const LINK_IN_TAG = new RegExp(`wabiwikilink${OURS}(\\d+)x`, 'g');

/**
 * Draws a page and its [[links]]: `draw` makes safe HTML of the Markdown, and after that `link` puts the
 * tag around the words of each link, because parseMessage reads "#wikipage-…" as a room. A link in the
 * words of another link would end that one and the cover of hidden words with it, so there it is words alone.
 * In a tag, as in the address of a link, it would end the tag: there it stays as it was written.
 */
export function drawWikiLinks(markdown: string, draw: (staged: string) => string, link: (title: string, words: string) => string): string {
	const links: { title: string; words: string; written: string }[] = [];
	const staged = mapWikiLinks(markdown, (title, label) => {
		const said = label || title;
		links.push({ title, words: mapPieces(said, ({ words }) => `${COVER}${escapeWikiText(words)}</span>`, escapeWikiText), written: escapeWikiText(veiled(`[[${label ? `${title}|${label}` : title}]]`)) });
		return `wabiwikilink${OURS}${links.length - 1}x`;
	});
	let inLink = false;
	return draw(staged).replace(TAG_OR_LINK, (found: string, tag?: string, index?: string) => {
		if (tag) {
			if (tag.toLowerCase() === 'a') inLink = !found.startsWith('</');
			return found.replace(LINK_IN_TAG, (typed, at) => links[at]?.written ?? typed);
		}
		const at = links[Number(index)];
		return !at ? found : inLink ? at.words : link(at.title, at.words);
	});
}

/** The titles a page links to with [[Title]], each once, in the order they stand there. A link between ||marks|| is not told. */
export function wikiLinkTitles(markdown: string): string[] {
	const titles = new Map<string, string>();
	mapWikiLinks(veiled(markdown), (title) => {
		const key = title.toLocaleLowerCase();
		if (title && !titles.has(key)) titles.set(key, title);
		return '';
	});
	return [...titles.values()];
}

/**
 * A title down to its letters and numbers, for links that differ in case, accents or punctuation.
 * Vowel and tone signs stay (Thai, Hindi): without them different words would become the same.
 */
function wikiTitleWords(title: string): string {
	return title.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^\p{Letter}\p{Mark}\p{Number}]+/u).filter(Boolean).join('-');
}

/**
 * Finds the page a [[Title]] means: by its title, then its slug, then its words alone. A title
 * without any word (an emoji) only matches as it is written.
 */
export function wikiLinkIndex(pages: WikiPage[]): (title: string) => WikiPage | undefined {
	const byTitle = new Map<string, WikiPage>();
	const bySlug = new Map<string, WikiPage>();
	const byWords = new Map<string, WikiPage>();
	const first = (map: Map<string, WikiPage>, key: string, page: WikiPage) => { if (key && !map.has(key)) map.set(key, page); };
	for (const page of pages) {
		if (page.isDeleted) continue;
		first(byTitle, page.title.trim().toLocaleLowerCase(), page);
		first(bySlug, page.slug, page);
		first(byWords, wikiTitleWords(page.title), page);
	}
	return (title) => {
		const key = title.trim().toLocaleLowerCase();
		return byTitle.get(key) ?? bySlug.get(key) ?? byWords.get(wikiTitleWords(title));
	};
}

/** Pages that link to this one, in reading order. */
export function wikiBacklinks(pages: WikiPage[], pageId: string): WikiPage[] {
	const target = wikiLinkIndex(pages);
	return wikiReadingOrder(pages).filter((page) => page.pageId !== pageId && wikiLinkTitles(page.body).some((title) => target(title)?.pageId === pageId));
}

export interface WikiWantedPage {
	title: string;
	/** The pages that link to it. */
	from: WikiPage[];
}

/** Titles that pages link to and nobody has written yet, the most linked ones first. */
export function wikiWantedPages(pages: WikiPage[]): WikiWantedPage[] {
	const target = wikiLinkIndex(pages);
	const wanted = new Map<string, WikiWantedPage>();
	for (const page of wikiReadingOrder(pages)) {
		for (const title of wikiLinkTitles(page.body)) {
			if (target(title)) continue;
			const key = wikiTitleWords(title) || title.toLocaleLowerCase();
			const known = wanted.get(key);
			if (!known) wanted.set(key, { title, from: [page] });
			else if (!known.from.includes(page)) known.from.push(page);
		}
	}
	return [...wanted.values()].sort((a, b) => b.from.length - a.from.length);
}

/** The first words of a page for a list: no headings, code or tables, because those are no sentence. */
export function wikiLead(body: string, most = 150): string {
	const prose = veiled(body).replace(/```[\s\S]*?(?:```|$)/g, '\n').split('\n').filter((line) => !/^\s*(?:#{1,6}\s|\|)/.test(line)).join('\n');
	return clip(plainWords(prose), most);
}

export function wikiPageLink(server: string, channelId: string, pageId: string): string {
	const query = new URLSearchParams({ wabiNav: 'wiki_page', channelId, pageId });
	return server.replace(/\/$/, '') + '/?' + query;
}

export function wikiDate(micros: number): Date | null {
	const date = new Date(micros > 1e14 ? Math.floor(micros / 1000) : micros);
	return micros > 0 && Number.isFinite(date.getTime()) ? date : null;
}

export function wikiTimestamp(micros: number): string {
	return wikiDate(micros)?.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' }) ?? '—';
}

export function getWikiCitation(
	serverUrl: string,
	channelId: string,
	page: Pick<WikiPage, 'pageId' | 'slug' | 'title' | 'updatedAtMicros'>
): WikiCitation {
	const url = wikiPageLink(serverUrl, channelId, page.pageId);
	const date = wikiDate(page.updatedAtMicros)?.toISOString().slice(0, 10) ?? 'unknown date';
	return { label: page.title + ' — Wabi, updated ' + date, url };
}

export function extractWikiHeadings(markdown: string): WikiHeading[] {
	const usedIds = new Map<string, number>();
	const headings: WikiHeading[] = [];

	for (const line of markdown.split(/\r?\n/)) {
		const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
		if (!match) continue;
		const text = match[2].replace(/[*_`]/g, '').trim();
		if (!text) continue;
		const baseId = slugifyWikiTitle(text) || 'section';
		const count = usedIds.get(baseId) ?? 0;
		usedIds.set(baseId, count + 1);
		headings.push({ id: count ? `${baseId}-${count + 1}` : baseId, level: match[1].length, text });
	}

	return headings;
}

/** All terms must occur, possibly in different parts of the article. Prefer the
 * full phrase in a title, then all terms in the title, then a passage in the text. */
export function searchWikiPages(pages: WikiPage[], query: string, excerptRadius = 52): WikiSearchResult[] {
	const phrase = query.toLowerCase().trim().replace(/\s+/g, ' ');
	if (!phrase) return [];
	const terms = [...new Set(phrase.split(' '))];
	const hits: (WikiSearchResult & { rank: number })[] = [];
	for (const page of pages) {
		if (page.isDeleted) continue;
		const title = page.title.toLowerCase();
		const body = page.body.toLowerCase();
		if (!terms.every((term) => title.includes(term) || body.includes(term))) continue;
		const rank = title === phrase ? 0 : title.startsWith(phrase) ? 1 : title.includes(phrase) ? 2
			: terms.every((term) => title.includes(term)) ? 3 : body.includes(phrase) ? 4 : 5;
		const needle = body.includes(phrase) ? phrase : terms.find((term) => !title.includes(term)) ?? terms.find((term) => body.includes(term));
		// The words as the page shows them. A hit in a link's address is in the Markdown only. A hit under
		// a spoiler is in neither, and the page then shows its first words.
		let passage = plainWords(page.body);
		let pos = needle ? passage.toLowerCase().indexOf(needle) : 0;
		if (pos < 0) {
			const source = veiled(page.body);
			pos = source.toLowerCase().indexOf(needle!);
			if (pos >= 0) passage = source;
		}
		const length = pos < 0 ? 0 : needle?.length ?? 0;
		pos = Math.max(0, pos);
		let start = Math.max(0, pos - excerptRadius);
		let end = Math.min(passage.length, pos + length + excerptRadius);
		if (start > 0) {
			const word = passage.indexOf(' ', start);
			if (word >= start && word < pos) start = word + 1;
		}
		if (end < passage.length) {
			const word = passage.lastIndexOf(' ', end);
			if (word > pos + length) end = word;
		}
		const excerpt = (start ? '…' : '') + passage.slice(start, end).replace(/\s/g, ' ') + (end < passage.length ? '…' : '');
		const matchStart = pos - start + (start ? 1 : 0);
		hits.push({ page, rank, excerpt, matchStart, matchEnd: matchStart + length });
	}
	return hits.sort((a, b) => a.rank - b.rank || b.page.updatedAtMicros - a.page.updatedAtMicros || comparePages(a.page, b.page));
}

/** Literal text segments only. A search string must never become a regexp or HTML. */
export function wikiHighlights(text: string, query: string) {
	const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	const lower = text.toLowerCase();
	const parts: { text: string; hit: boolean }[] = [];
	let cursor = 0;
	while (cursor < text.length) {
		const match = terms.find(term => lower.startsWith(term, cursor));
		const end = cursor + (match?.length ?? 1);
		const previous = parts.at(-1);
		if (previous && previous.hit === !!match) previous.text += text.slice(cursor, end);
		else parts.push({ text: text.slice(cursor, end), hit: !!match });
		cursor = end;
	}
	return parts;
}

export function insertWikiMarkdown(text: string, selectionStart: number, selectionEnd: number, insertion: string): {
	value: string;
	selectionStart: number;
	selectionEnd: number;
} {
	const start = Math.max(0, Math.min(selectionStart, text.length));
	const end = Math.max(start, Math.min(selectionEnd, text.length));
	const value = `${text.slice(0, start)}${insertion}${text.slice(end)}`;
	return { value, selectionStart: start, selectionEnd: start + insertion.length };
}

export function formatWikiCitationMarkdown(citation: WikiCitation): string {
	const label = citation.label.replace(/([\\[\]])/g, '\\$1').replace(/[\r\n]+/g, ' ');
	return `[${label}](${citation.url})`;
}
