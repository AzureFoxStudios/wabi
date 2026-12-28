/**
 * A profile page: what somebody puts on their own profile. The server keeps and checks it
 * (core/crates/wabi-server/src/api/profile_page.rs); the limits and words here mirror that file.
 *
 * It is a closed list of ids, short text, links and uploaded pictures. A page never brings CSS or HTML, so
 * the worst it can do to a visitor is bad taste, and "Show plainly" takes care of that.
 */
import { MAX_ACHIEVEMENTS, readAchievements, writeAchievement, type PageAchievement } from './achievements';

export const PAGE_LIMITS = {
	headline: 80, pronouns: 24, stickers: 8, blocks: 12, title: 40, about: 1500, short: 280, by: 60,
	rows: 6, items: 8, links: 8, pictures: 6, line: 80, label: 40, alt: 160, url: 500, bytes: 16 * 1024
} as const;

export const FRAMES = ['none', 'ring', 'polaroid', 'tape', 'stamp', 'petals'] as const;
export type PageFrame = (typeof FRAMES)[number];
export const BLOCK_TYPES = ['about', 'now', 'top', 'games', 'play', 'pictures', 'links', 'quote', 'hello', 'badges'] as const;
export type BlockType = (typeof BLOCK_TYPES)[number];
export const DOINGS = ['playing', 'listening', 'watching', 'reading', 'making', 'learning'] as const;
export type Doing = (typeof DOINGS)[number];
export const PLAY_WORDS = ['relaxed', 'competitive', 'coop', 'newcomers', 'learning', 'voice', 'text', 'short', 'long', 'crossplay'] as const;
export const HELLO_WORDS = ['anytime', 'message_first', 'ask_first', 'slow', 'shy', 'topics'] as const;
/** A page has at most one of these. */
export const SINGLE_BLOCKS: readonly BlockType[] = ['games', 'play', 'hello', 'badges'];
/** What stands in the narrow column until somebody moves it. */
const NARROW: readonly BlockType[] = ['now', 'links', 'play', 'hello', 'quote'];

export interface PageRow { doing: Doing; text: string }
export interface PageLink { label: string; url: string }
export interface PagePicture { url: string; alt: string }
export interface PageBlock {
	type: BlockType;
	side: boolean;
	title: string;
	text: string;
	by: string;
	rows: PageRow[];
	items: string[];
	links: PageLink[];
	pictures: PagePicture[];
	styles: string[];
	achievements: PageAchievement[];
}
export interface ProfilePage {
	rev: string;
	/** Id of the theme the profile wears; '' for the visitor's own. */
	look: string;
	frame: PageFrame;
	headline: string;
	pronouns: string;
	stickers: string[];
	scatter: number;
	blocks: PageBlock[];
}
/** What the member list says about somebody's page: enough for the small card. */
export interface ProfilePageHint { rev: string; look: string; frame: PageFrame; pronouns: string }

const record = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {});
const list = (value: unknown, max: number): unknown[] => (Array.isArray(value) ? value.slice(0, max) : []);
const words = (value: unknown, max: number): string => (typeof value === 'string' ? [...value].slice(0, max).join('') : '');
const one = <T extends string>(value: unknown, known: readonly T[], otherwise: T): T => (known.includes(value as T) ? value as T : otherwise);

export function newBlock(type: BlockType): PageBlock {
	return { type, side: NARROW.includes(type), title: '', text: '', by: '', rows: [], items: [], links: [], pictures: [], styles: [], achievements: [] };
}

export function newPage(): ProfilePage {
	return { rev: '', look: '', frame: 'none', headline: '', pronouns: '', stickers: [], scatter: 1, blocks: [] };
}

/** A web address that may stand on a page, or null. The visitor sees its real host next to the label. */
export function pageLink(raw: string): URL | null {
	try {
		const url = new URL(raw.trim());
		return /^https?:$/.test(url.protocol) && url.hostname && !url.username && !url.password && url.href.length <= PAGE_LIMITS.url ? url : null;
	} catch {
		return null;
	}
}

/** Only pictures of this server: whoever serves a picture learns who looked at it. */
export const isPagePicture = (url: string): boolean => /^\/uploads\/[^/?#]+$/.test(url) && !url.includes('..');

function readBlock(value: unknown): PageBlock | null {
	const raw = record(value);
	if (!BLOCK_TYPES.includes(raw.type as BlockType)) return null;
	const type = raw.type as BlockType;
	const known: readonly string[] = type === 'play' ? PLAY_WORDS : type === 'hello' ? HELLO_WORDS : [];
	return {
		type,
		side: raw.side === true,
		title: words(raw.title, PAGE_LIMITS.title),
		text: words(raw.text, type === 'about' ? PAGE_LIMITS.about : PAGE_LIMITS.short),
		by: words(raw.by, PAGE_LIMITS.by),
		rows: list(raw.rows, PAGE_LIMITS.rows).map(record).filter((row) => DOINGS.includes(row.doing as Doing))
			.map((row) => ({ doing: row.doing as Doing, text: words(row.text, PAGE_LIMITS.line) })),
		items: list(raw.items, PAGE_LIMITS.items).map((item) => words(item, PAGE_LIMITS.line)),
		links: list(raw.links, PAGE_LIMITS.links).map(record).filter((link) => typeof link.url === 'string' && pageLink(link.url))
			.map((link) => ({ label: words(link.label, PAGE_LIMITS.label), url: link.url as string })),
		pictures: list(raw.pictures, PAGE_LIMITS.pictures).map(record).filter((picture) => typeof picture.url === 'string' && isPagePicture(picture.url))
			.map((picture) => ({ url: picture.url as string, alt: words(picture.alt, PAGE_LIMITS.alt) })),
		styles: [...new Set(list(raw.styles, known.length).filter((style): style is string => known.includes(style as string)))],
		achievements: type === 'badges' ? readAchievements(raw.achievements, MAX_ACHIEVEMENTS) : []
	};
}

/** A page from the server. What this app does not know is left out; null when there is none. */
export function readPage(value: unknown): ProfilePage | null {
	const raw = record(value);
	if (raw.v !== 1) return null;
	return {
		rev: words(raw.rev, 32),
		look: words(raw.look, 32),
		frame: one(raw.frame, FRAMES, 'none'),
		headline: words(raw.headline, PAGE_LIMITS.headline),
		pronouns: words(raw.pronouns, PAGE_LIMITS.pronouns),
		stickers: list(raw.stickers, PAGE_LIMITS.stickers).map((sticker) => words(sticker, 16)).filter(isSticker),
		scatter: Number.isInteger(raw.scatter) && (raw.scatter as number) >= 0 ? raw.scatter as number : 1,
		blocks: list(raw.blocks, PAGE_LIMITS.blocks).map(readBlock).filter((block): block is PageBlock => block !== null)
	};
}

export function readHint(value: unknown): ProfilePageHint | null {
	const raw = record(value);
	const rev = words(raw.rev, 32);
	return rev ? { rev, look: words(raw.look, 32), frame: one(raw.frame, FRAMES, 'none'), pronouns: words(raw.pronouns, PAGE_LIMITS.pronouns) } : null;
}

const EMOJI = /^(?:\p{Regional_Indicator}{2}|[0-9#*]\uFE0F\u20E3|\p{Extended_Pictographic}(?:\uFE0F|[\u{1F3FB}-\u{1F3FF}])?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|[\u{1F3FB}-\u{1F3FF}])?)*)$/u;
/** One whole emoji, which is all a sticker can be. */
export const isSticker = (text: string): boolean => EMOJI.test(text);

/** Whether there is anything in this block. Games come from the game board, badges from the server. */
export function hasContent(block: PageBlock): boolean {
	return block.type === 'games' || block.type === 'badges' || Boolean(block.text.trim()) || block.styles.length > 0 || block.pictures.length > 0
		|| block.rows.some((row) => row.text.trim()) || block.items.some((item) => item.trim()) || block.links.some((link) => link.url.trim());
}

/** What is sent: trimmed, without empty lines and empty blocks, and only the fields a block uses. */
export function writePage(page: ProfilePage): Record<string, unknown> {
	const blocks = page.blocks.filter(hasContent).map((block) => {
		const wire: Record<string, unknown> = { type: block.type, side: block.side };
		const put = (key: string, value: string | unknown[]) => { if (value.length) wire[key] = value; };
		put('title', block.title.trim());
		put('text', block.text.trim());
		if (block.type === 'quote') put('by', block.by.trim());
		put('rows', block.rows.filter((row) => row.text.trim()).map((row) => ({ doing: row.doing, text: row.text.trim() })));
		put('items', block.items.map((item) => item.trim()).filter(Boolean));
		put('links', block.links.filter((link) => link.url.trim()).map((link) => ({ label: link.label.trim(), url: link.url.trim() })));
		put('pictures', block.pictures.map((picture) => ({ url: picture.url, alt: picture.alt.trim() })));
		put('styles', [...block.styles]);
		put('achievements', block.achievements.map(writeAchievement));
		return wire;
	});
	return {
		v: 1, rev: page.rev, look: page.look, frame: page.frame, headline: page.headline.trim(), pronouns: page.pronouns.trim(),
		stickers: [...page.stickers], scatter: page.scatter, blocks
	};
}

export type PageProblem = { block: number; field: 'link'; at: number } | { block: -1; field: 'size'; at: 0 };

/** The first thing the server would refuse, so that it can be pointed at instead. */
export function pageProblem(page: ProfilePage): PageProblem | null {
	for (const [index, block] of page.blocks.entries()) {
		const at = block.links.findIndex((link) => link.url.trim() && !pageLink(link.url));
		if (at >= 0) return { block: index, field: 'link', at };
	}
	return new TextEncoder().encode(JSON.stringify(writePage(page))).length > PAGE_LIMITS.bytes ? { block: -1, field: 'size', at: 0 } : null;
}

export const samePage = (a: ProfilePage, b: ProfilePage): boolean => JSON.stringify(writePage(a)) === JSON.stringify(writePage(b));

/** Move a block; `to` outside the list changes nothing. */
export function moveBlock(blocks: PageBlock[], from: number, to: number): PageBlock[] {
	if (to < 0 || to >= blocks.length || from === to) return blocks;
	const next = [...blocks];
	next.splice(to, 0, ...next.splice(from, 1));
	return next;
}

/** A small, repeatable source of chance: the same page looks the same to everybody. */
export function chance(seed: number): () => number {
	let state = (seed >>> 0) || 1;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

export interface PlacedSticker { sticker: string; x: number; y: number; turn: number; size: number }

/**
 * Where the stickers fall on the top picture: each in its own column, so they never pile up, and clear of
 * the left end where the portrait stands. In percent of the picture.
 */
export function placeStickers(stickers: readonly string[], seed: number): PlacedSticker[] {
	const next = chance(seed);
	const slots = stickers.map((_, index) => index);
	for (let i = slots.length - 1; i > 0; i--) {
		const j = Math.floor(next() * (i + 1));
		[slots[i], slots[j]] = [slots[j], slots[i]];
	}
	const width = 68 / Math.max(stickers.length, 1);
	return stickers.map((sticker, index) => ({
		sticker,
		x: 30 + width * (slots[index] + 0.2 + next() * 0.6),
		y: 14 + next() * 56,
		turn: Math.round(next() * 44 - 22),
		size: Math.round(26 + next() * 18)
	}));
}
