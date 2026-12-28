import type { WikiPage } from './wikiStore';
import { clip, plainWords } from './forumPreview';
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
	const parentOf = (page: WikiPage) => (page.parentPageId ? nodes.get(page.parentPageId) : undefined);
	// Two people can file two pages under each other at the same moment. The first page of such a
	// circle stands at the top level; otherwise the whole circle would be missing from the tree.
	const opened = new Set<string>();
	const opensCircle = (page: WikiPage) => {
		const circle = new Set<string>([page.pageId]);
		for (let up = parentOf(page); up; up = parentOf(up.page)) {
			if (up.page.pageId === page.pageId) return ![...circle].some((id) => opened.has(id));
			if (circle.has(up.page.pageId)) return false;
			circle.add(up.page.pageId);
		}
		return false;
	};

	for (const node of nodes.values()) {
		const parent = parentOf(node.page);
		if (parent && !opensCircle(node.page)) parent.children.push(node);
		else {
			if (parent) opened.add(node.page.pageId);
			roots.push(node);
		}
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
 * Where a page can be filed: the top level (value ''), then every page, as deep as in the tree.
 * A page being moved cannot go under itself or under a page of its own.
 */
export function wikiParentOptions(pages: WikiPage[], topLevel: string, movingPageId?: string | null): { value: string; label: string; depth: number }[] {
	const walk = (nodes: WikiTreeNode[], depth: number): { value: string; label: string; depth: number }[] =>
		nodes.flatMap((node) => (node.page.pageId === movingPageId ? [] : [
			{ value: node.page.pageId, label: node.page.title, depth },
			...walk(node.children, depth + 1)
		]));
	return [{ value: '', label: topLevel, depth: 0 }, ...walk(buildWikiTree(pages), 0)];
}

/**
 * A kept version holds the text from before an edit, with the account and the time of that edit. So
 * its name is who replaced the text, not who wrote it. `say` gives the words of a text key.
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

/** The titles a page links to with [[Title]], each once, in the order they stand there. */
export function wikiLinkTitles(markdown: string): string[] {
	const titles = new Map<string, string>();
	mapWikiLinks(markdown, (title) => {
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
	const prose = body.replace(/```[\s\S]*?(?:```|$)/g, '\n').split('\n').filter((line) => !/^\s*(?:#{1,6}\s|\|)/.test(line)).join('\n');
	return clip(plainWords(prose), most);
}

export interface WikiSnippet {
	before: string;
	match: string;
	after: string;
}

/** Why a page is among the search results when its title does not say so: the first match in its text. */
export function wikiSearchSnippet(page: Pick<WikiPage, 'title' | 'body'>, query: string, before = 18, after = 60): WikiSnippet | null {
	const needle = query.trim();
	if (!needle || page.title.toLocaleLowerCase().includes(needle.toLocaleLowerCase())) return null;
	const words = plainWords(page.body);
	const hit = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'), 'iu').exec(words);
	if (!hit) return null;
	const end = hit.index + hit[0].length;
	let start = Math.max(0, hit.index - before);
	// Start at a word, unless that would leave nothing in front of the match.
	const space = start > 0 ? words.slice(start, hit.index).search(/\s/) : -1;
	if (space >= 0 && start + space + 1 < hit.index) start += space + 1;
	return {
		before: `${start > 0 ? '…' : ''}${words.slice(start, hit.index)}`,
		match: hit[0],
		after: clip(words.slice(end), after)
	};
}

export function getWikiCitation(
	serverUrl: string,
	channelId: string,
	page: Pick<WikiPage, 'pageId' | 'slug' | 'title' | 'updatedAtMicros'>
): WikiCitation {
	const origin = serverUrl.replace(/\/$/, '');
	const slug = page.slug || slugifyWikiTitle(page.title) || page.pageId;
	const url = `${origin}/wiki/${encodeURIComponent(channelId)}/${encodeURIComponent(slug)}`;
	const updatedMs = page.updatedAtMicros > 1e12 ? Math.floor(page.updatedAtMicros / 1000) : page.updatedAtMicros;
	const date = updatedMs > 0 ? new Date(updatedMs).toISOString().slice(0, 10) : 'unknown date';
	return { label: `${page.title} — Wabi, updated ${date}`, url };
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

export function searchWikiPages(pages: WikiPage[], query: string, excerptRadius = 80): WikiSearchResult[] {
	const needle = query.trim().toLocaleLowerCase();
	if (!needle) return [];

	return sortWikiPages(pages)
		.map((page) => {
			const haystack = `${page.title}\n${page.body}`;
			const matchStart = haystack.toLocaleLowerCase().indexOf(needle);
			if (matchStart < 0) return null;
			const start = Math.max(0, matchStart - excerptRadius);
			const end = Math.min(haystack.length, matchStart + needle.length + excerptRadius);
			return {
				page,
				excerpt: `${start > 0 ? '…' : ''}${haystack.slice(start, end)}${end < haystack.length ? '…' : ''}`,
				matchStart: matchStart - start + (start > 0 ? 1 : 0),
				matchEnd: matchStart - start + needle.length + (start > 0 ? 1 : 0),
			};
		})
		.filter((result): result is WikiSearchResult => result !== null);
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
	return `[${citation.label}](${citation.url})`;
}
