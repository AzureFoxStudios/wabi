/**
 * The parts of a post: its title, what it opens with, its sections, and the lines that start with a
 * bold word ("**Chat**: tables"). Read from the ordinary Markdown of a message, so there is nothing
 * extra to store, and an older Wabi shows the same post as plain text. ||Hidden words|| are whole in
 * whatever part they are in, with their marks.
 *
 * Announcement rooms draw the opening as a card (AnnouncementPost.svelte), the Reader the whole post.
 */
import { Marked, type Token, type Tokens } from 'marked';
import { holdPieces } from '../hiddenWords';

/** One line of a list that says what it is about before it says it. */
export interface PostEntry {
	label: string;
	/** Markdown. */
	text: string;
}
export type PostBlock = { kind: 'text'; text: string } | { kind: 'entries'; entries: PostEntry[] };
export interface PostSection {
	title: string;
	/** 2 or 3, as in h2 and h3. */
	level: 2 | 3;
	blocks: PostBlock[];
}
export interface Post {
	/** Plain words, or '' when the post does not start with a title. */
	title: string;
	/** Everything before the first section. */
	lead: PostBlock[];
	sections: PostSection[];
}

const reader = new Marked({ gfm: true, breaks: true, async: false });

const plain = (text: string) => text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*`]/g, '').trim();

/** "**Chat**: tables", "**Chat:** tables", "**Chat** - tables" or the text on the next line. */
const LABELLED = /^(\*\*|__)((?:(?!\1)[^\n])+?)([:：]?)\1([ \t]*[:：][ \t]*|[ \t]+[-–—][ \t]+|[ \t]*\n|[ \t]+)([\s\S]+)$/;

export function readEntry(source: string): PostEntry | null {
	const found = LABELLED.exec(source.trim());
	if (!found) return null;
	const [, , label, colon, gap, text] = found;
	// "**Interface size** makes everything larger" is a sentence, not a label.
	if (!colon && !gap.trim() && !gap.includes('\n')) return null;
	return plain(label) && text.trim() ? { label: plain(label), text: text.trim() } : null;
}

/** A line of its own that is only bold, which is how people write a heading in a chat. */
function boldLine(token: Token): { title: string; rest: string } | null {
	if (token.type !== 'paragraph') return null;
	const [first, next] = (token as Tokens.Paragraph).tokens;
	if (first?.type !== 'strong' || (next && next.type !== 'br')) return null;
	const title = plain((first as Tokens.Strong).text);
	return title ? { title, rest: next ? token.raw.slice(token.raw.indexOf('\n') + 1).trim() : '' } : null;
}

export function readPost(markdown: string): Post {
	const post: Post = { title: '', lead: [], sections: [] };
	let blocks = post.lead;
	let started = false;
	const { held, whole } = holdPieces(markdown.replace(/\r\n?/g, '\n'));
	const addText = (raw: string) => {
		const text = raw.replace(/^\n+|\s+$/g, '');
		if (!text) return;
		const last = blocks.at(-1);
		if (last?.kind === 'text') last.text += `\n\n${text}`;
		else blocks.push({ kind: 'text', text });
	};
	for (const token of reader.lexer(held)) {
		if (token.type === 'space') continue;
		const heading = token.type === 'heading' ? { title: plain((token as Tokens.Heading).text), rest: '' } : boldLine(token);
		if (heading?.title) {
			const title = whole(heading.title);
			if (!started) post.title = title;
			else {
				blocks = [];
				post.sections.push({ title, level: token.type === 'heading' && (token as Tokens.Heading).depth > 2 ? 3 : 2, blocks });
			}
			if (heading.rest) addText(heading.rest);
		} else {
			const items = token.type === 'list' ? (token as Tokens.List).items : [];
			const entries = items.map((item) => (item.task ? null : readEntry(item.text)));
			if (entries.length && entries.every((entry) => entry !== null)) blocks.push({ kind: 'entries', entries: entries.map(({ label, text }) => ({ label: whole(label), text: whole(text) })) });
			else addText(token.raw);
		}
		started = true;
	}
	// Once all of a text is together: half a block of code in its last line may reach back to hidden words.
	for (const block of [post.lead, ...post.sections.map((section) => section.blocks)].flat()) if (block.kind === 'text') block.text = whole(block.text);
	return post;
}

const entriesOf = (blocks: readonly PostBlock[]) => blocks.flatMap((block) => (block.kind === 'entries' ? block.entries : []));
const words = (text: string) => text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
const withoutType = (name: string) => name.replace(/\.[a-z0-9]{2,5}$/i, '');

/** What a picture shows, for whoever cannot see it: all there is to go by is its file name. */
export const pictureWords = (name: string): string => withoutType(name).replace(/[-_]+/g, ' ').trim();

export interface PlacedPictures<P> {
	/** The first picture, unless it belongs to one of the lines. */
	cover: P | null;
	of: ReadonlyMap<PostEntry, P>;
	/** The ones that belong to nothing, in their order. */
	rest: P[];
}

/** A picture belongs to the line whose label is in its file name: `profile-pages.png` to "Profile pages". */
export function placePictures<P extends { name: string }>(post: Post, pictures: readonly P[]): PlacedPictures<P> {
	const left = pictures.map((picture) => ({ picture, words: words(withoutType(picture.name)) }));
	const of = new Map<PostEntry, P>();
	for (const entry of [...entriesOf(post.lead), ...post.sections.flatMap((section) => entriesOf(section.blocks))]) {
		const label = words(entry.label);
		if (!label.length) continue;
		const fits = left.filter((one) => label.every((word) => one.words.includes(word)));
		if (!fits.length) continue;
		// wiki.png before "wiki-history.png" for "Wiki".
		const best = fits.reduce((a, b) => (b.words.length < a.words.length ? b : a));
		of.set(entry, best.picture);
		left.splice(left.indexOf(best), 1);
	}
	const cover = pictures.length && left[0]?.picture === pictures[0] ? left.shift()!.picture : null;
	return { cover, of, rest: left.map((one) => one.picture) };
}

/** Lines that follow each other under one label, so that it is said once. */
export function groupEntries(entries: readonly PostEntry[]): { label: string; entries: PostEntry[] }[] {
	const groups: { label: string; entries: PostEntry[] }[] = [];
	for (const entry of entries) {
		const last = groups.at(-1);
		if (last?.label === entry.label) last.entries.push(entry);
		else groups.push({ label: entry.label, entries: [entry] });
	}
	return groups;
}

/** How many lines a section lists; 0 for one that is only text. */
export const countEntries = (section: PostSection): number => entriesOf(section.blocks).length;
