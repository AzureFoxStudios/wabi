import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
	BLOCK_TYPES, DOINGS, FRAMES, hasContent, HELLO_WORDS, isPagePicture, isSticker, moveBlock, newBlock, newPage, PAGE_LIMITS, pageLink,
	pageProblem, placeStickers, PLAY_WORDS, readHint, readPage, samePage, writePage
} from './model';

const server = readFileSync(new URL('../../../../core/crates/wabi-server/src/api/profile_page.rs', import.meta.url), 'utf8');
const rustEnum = (name: string) => /\{([^]*?)\n\}/.exec(server.slice(server.indexOf(`enum ${name} `)))![1]
	.replace(/#\[\w+\]/g, '').split(',').map((word) => word.trim().toLowerCase()).filter(Boolean);
const rustWords = (name: string) => [...new RegExp(`const ${name}: &\\[&str\\] = &\\[([^\\]]+)\\]`).exec(server)![1].matchAll(/"(\w+)"/g)].map((match) => match[1]);
const rustNumber = (name: string) => Function(`return ${new RegExp(`const ${name}: usize = ([\\d *]+);`).exec(server)![1]}`)() as number;

describe('the app and the server agree', () => {
	test('on the words', () => {
		expect(rustEnum('Frame')).toEqual([...FRAMES]);
		expect(rustEnum('BlockKind').sort()).toEqual([...BLOCK_TYPES].sort());
		expect(rustEnum('Doing')).toEqual([...DOINGS]);
		expect(rustWords('PLAY')).toEqual([...PLAY_WORDS]);
		expect(rustWords('HELLO')).toEqual([...HELLO_WORDS]);
	});
	test('on the limits', () => {
		expect([rustNumber('MAX_BYTES'), rustNumber('MAX_BLOCKS'), rustNumber('MAX_STICKERS'), rustNumber('MAX_LIST'), rustNumber('MAX_ROWS'), rustNumber('MAX_PICTURES')])
			.toEqual([PAGE_LIMITS.bytes, PAGE_LIMITS.blocks, PAGE_LIMITS.stickers, PAGE_LIMITS.items, PAGE_LIMITS.rows, PAGE_LIMITS.pictures]);
		for (const [what, max] of [['headline', PAGE_LIMITS.headline], ['pronouns', PAGE_LIMITS.pronouns]] as const) expect(server).toContain(`the ${what}", ${max}, false`);
		expect(server).toContain(`About => (${PAGE_LIMITS.about}, true)`);
		expect(server).toContain(`Quote | Play | Hello => (${PAGE_LIMITS.short}, true)`);
	});
});

describe('reading a page', () => {
	test('there is none', () => {
		for (const value of [null, undefined, 'x', [], {}, { v: 2 }]) expect(readPage(value)).toBeNull();
	});
	test('what this app does not know is left out', () => {
		const page = readPage({
			v: 1, rev: 'a', look: 'krathong', frame: 'neon', css: 'body{}', stickers: ['🌿', 'x', '<b>'], scatter: -4,
			blocks: [
				{ type: 'video', url: 'x' }, 'text',
				{ type: 'now', rows: [{ doing: 'smelling', text: 'a' }, { doing: 'reading', text: 'b' }] },
				{ type: 'links', links: [{ label: 'a', url: 'javascript:alert(1)' }, { label: 'b', url: 'https://example.org' }, { url: 'https://a@b.example' }] },
				{ type: 'pictures', pictures: [{ url: 'https://tracker.example/x.png' }, { url: '/uploads/a.png', alt: 7 }] },
				{ type: 'play', styles: ['relaxed', 'relaxed', 'anytime'] }
			]
		})!;
		expect(page.frame).toBe('none');
		expect(page.scatter).toBe(1);
		expect(page.stickers).toEqual(['🌿']);
		expect(page.blocks.map((block) => block.type)).toEqual(['now', 'links', 'pictures', 'play']);
		expect(page.blocks[0].rows).toEqual([{ doing: 'reading', text: 'b' }]);
		expect(page.blocks[1].links).toEqual([{ label: 'b', url: 'https://example.org' }]);
		expect(page.blocks[2].pictures).toEqual([{ url: '/uploads/a.png', alt: '' }]);
		expect(page.blocks[3].styles).toEqual(['relaxed']);
		expect('css' in page).toBe(false);
	});
	test('the hint of the member list', () => {
		expect(readHint(null)).toBeNull();
		expect(readHint({ look: 'dark' })).toBeNull();
		expect(readHint({ rev: 'a', look: 'dark', frame: 'x' })).toEqual({ rev: 'a', look: 'dark', frame: 'none', pronouns: '' });
	});
});

describe('writing a page', () => {
	const draft = () => ({
		...newPage(), headline: '  Hi ', blocks: [
			{ ...newBlock('about'), text: ' me ' }, newBlock('quote'),
			{ ...newBlock('top'), items: ['a', ' ', 'b'], title: ' Eight ' },
			{ ...newBlock('links'), links: [{ label: '', url: '' }, { label: 'x', url: ' https://example.org/ ' }] },
			newBlock('games')
		]
	});
	test('empty lines and blocks stay here', () => {
		const wire = writePage(draft()) as { headline: string; blocks: Record<string, unknown>[] };
		expect(wire.headline).toBe('Hi');
		expect(wire.blocks).toEqual([
			{ type: 'about', side: false, text: 'me' }, { type: 'top', side: false, title: 'Eight', items: ['a', 'b'] },
			{ type: 'links', side: true, links: [{ label: 'x', url: 'https://example.org/' }] }, { type: 'games', side: false }
		]);
		expect(writePage(readPage(wire)!)).toEqual(wire as unknown as Record<string, unknown>);
	});
	test('an empty block is no change', () => {
		const page = draft();
		expect(samePage(page, { ...page, blocks: [...page.blocks, newBlock('about')] })).toBe(true);
		expect(samePage(page, { ...page, look: 'dark' })).toBe(false);
		expect(hasContent(newBlock('games'))).toBe(true);
	});
	test('the first thing the server would refuse', () => {
		const page = draft();
		expect(pageProblem(page)).toBeNull();
		page.blocks[3].links.push({ label: '', url: 'example.org' });
		expect(pageProblem(page)).toEqual({ block: 3, field: 'link', at: 2 });
		expect(pageProblem({ ...newPage(), blocks: Array.from({ length: 12 }, () => ({ ...newBlock('about'), text: '字'.repeat(1500) })) })?.field).toBe('size');
	});
});

test('addresses and pictures', () => {
	expect(pageLink('https://bank.example@evil.example/')).toBeNull();
	expect(pageLink('https://пример.рф')!.host).toStartWith('xn--');
	for (const url of ['/uploads/a.png']) expect(isPagePicture(url)).toBe(true);
	for (const url of ['', '//x/a.png', '/uploads/', '/uploads/../a', '/uploads/a/b', '/uploads/a.png?ls=1', 'https://x/uploads/a.png']) expect(isPagePicture(url), url).toBe(false);
	for (const sticker of ['🌿', '❤️', '👩‍🎨', '🇹🇭', '👍🏽', '1️⃣']) expect(isSticker(sticker), sticker).toBe(true);
	for (const text of ['', 'a', '🌿🌿', '🇹']) expect(isSticker(text), text).toBe(false);
});

test('blocks move and stay inside the list', () => {
	const blocks = [newBlock('about'), newBlock('top'), newBlock('quote')];
	expect(moveBlock(blocks, 0, 2).map((block) => block.type)).toEqual(['top', 'quote', 'about']);
	expect(moveBlock(blocks, 0, -1)).toBe(blocks);
	expect(moveBlock(blocks, 2, 3)).toBe(blocks);
});

test('stickers fall the same way for everybody, in the picture and beside the portrait', () => {
	const eight = ['🌿', '⭐', '🎮', '🍜', '🐈', '🌊', '🎧', '🌙'];
	expect(placeStickers(eight, 7)).toEqual(placeStickers(eight, 7));
	expect(placeStickers(eight, 7)).not.toEqual(placeStickers(eight, 8));
	for (let seed = 0; seed < 200; seed++) {
		const placed = placeStickers(eight, seed);
		for (const { x, y } of placed) expect(x > 29 && x < 99 && y > 13 && y < 71).toBe(true);
		const columns = placed.map(({ x }) => x).sort((a, b) => a - b);
		for (let i = 1; i < columns.length; i++) expect(columns[i] - columns[i - 1]).toBeGreaterThan(3);
	}
});
