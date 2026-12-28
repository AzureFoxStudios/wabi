import type { WikiPage } from './wikiStore';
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

	// A bad import can contain parent cycles. Cut one edge per loop so every page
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

/** Destination labels disambiguate duplicate titles. Skipping a node skips
 * its whole branch, so a page can never be moved inside itself. */
export function wikiParentChoices(tree: WikiTreeNode[], moving?: string) {
	const choices: { pageId: string; label: string }[] = [];
	const stack = tree.map(node => ({ node, path: '' })).reverse();
	while (stack.length) {
		const { node, path } = stack.pop()!;
		if (node.page.pageId === moving) continue;
		const label = path + node.page.title;
		choices.push({pageId: node.page.pageId, label});
		for (let i = node.children.length - 1; i >= 0; i--) {
			stack.push({ node: node.children[i], path: label + ' › ' });
		}
	}
	return choices;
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

/** Prefer article text in snippets. Keep the raw passage for a hit inside a link destination. */
function snippetText(body: string): string {
	return body.replace(/^\s{0,3}#{1,6}\s+/gm, '')
		.replace(/\[\[([^\]\n|]+)(?:\|([^\]\n]+))?\]\]/g, (_, title, label) => label || title)
		.replace(/!?\[([^\]\n]*)\]\([^\s)]*\)/g, '$1')
		.replace(/\*\*([^*\n]+)\*\*/g, '$1')
		.replace(/\s+/g, ' ').trim();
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
		const clean = snippetText(page.body);
		const cleanPos = needle ? clean.toLowerCase().indexOf(needle) : 0;
		const passage = cleanPos < 0 ? page.body : clean;
		const pos = cleanPos < 0 ? body.indexOf(needle!) : cleanPos;
		let start = Math.max(0, pos - excerptRadius);
		let end = Math.min(passage.length, pos + (needle?.length ?? 0) + excerptRadius);
		if (start > 0) {
			const word = passage.indexOf(' ', start);
			if (word >= start && word < pos) start = word + 1;
		}
		if (end < passage.length) {
			const word = passage.lastIndexOf(' ', end);
			if (word > pos + (needle?.length ?? 0)) end = word;
		}
		const excerpt = (start ? '…' : '') + passage.slice(start, end).replace(/\s/g, ' ') + (end < passage.length ? '…' : '');
		const matchStart = pos - start + (start ? 1 : 0);
		hits.push({ page, rank, excerpt, matchStart, matchEnd: matchStart + (needle?.length ?? 0) });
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
