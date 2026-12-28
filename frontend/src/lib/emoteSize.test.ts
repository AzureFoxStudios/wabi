import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { detectMessageKind } from './components/chat/messageSend';
import { LARGE_EMOTES, isSticker, largeEmotes } from './emoteSize';

const own = '<img src="/uploads/a.png" alt=":cat-wave:" class="emoji-inline" title=":cat-wave:">';
const moving = '<img src="/uploads/b.gif?x=1&amp;y=2" alt=":spin:" class="emote emote-animated" title=":spin:">';
const count = (text: string) => largeEmotes(`<p>${text}</p>\n`);

describe('how many emotes a message of only emotes holds', () => {
	test('standard ones, uploaded ones and both', () => {
		expect(count('😂')).toBe(1);
		expect(count(own)).toBe(1);
		expect(count('😂😂')).toBe(2);
		expect(count(`${own}${moving}`)).toBe(2);
		expect(count(`😂 ${own} 🔥`)).toBe(3);
	});

	test('what is seen as one counts as one', () => {
		for (const one of ['👨‍👩‍👧‍👦', '🏳️‍🌈', '🏴‍☠️', '🇹🇭', '🏴󠁧󠁢󠁳󠁣󠁴󠁿', '👍🏽', '🤦🏽‍♀️', '🧑🏻‍❤️‍🧑🏿', '1️⃣', '#️⃣', '❤️', '❤', '☺️', '✌🏼', '⌚', '©️']) expect(count(one), one).toBe(1);
		expect(count('🇹🇭🇯🇵')).toBe(2);
		expect(count('👨‍👩‍👧👍🏽1️⃣❤️')).toBe(4);
	});

	test('spaces, lines and a spoiler between them change nothing', () => {
		expect(count(' 😂  🔥 ')).toBe(2);
		expect(count('😂&nbsp;🔥')).toBe(2);
		expect(count(`😂<br>${own}`)).toBe(2);
		expect(largeEmotes(`<p>😂</p>\n<p>🔥</p>\n`)).toBe(2);
		expect(count('<span class="spoiler" data-spoiler="true">😂</span>')).toBe(1);
	});

	test('anything else in the message leaves the normal size', () => {
		for (const text of ['hello', '😂 ha', 'ha 😂', '😂!', '7', '12', '#', '*', '1 😂', '©', '™', '→', '↔', '😂 :nobody_made_this:', '🇹', '❤︎', '&lt;3', '', ' ']) expect(count(text), text).toBeUndefined();
		for (const html of [
			'<img src="/uploads/photo.png" alt="😂">',
			'<img src="/uploads/photo.png" alt="a class=&quot;emoji-inline&quot;">',
			'<span class="mention-token">@😂</span>',
			'<a href="https://example.org">😂</a>',
			'<code>😂</code>'
		]) expect(count(html), html).toBeUndefined();
		expect(largeEmotes('<h1>😂</h1>\n')).toBeUndefined();
		expect(largeEmotes('<ul>\n<li>😂</li>\n</ul>\n')).toBeUndefined();
	});

	test('past the last step they have the normal size, and a wall of them costs nothing', () => {
		expect(count('😂'.repeat(LARGE_EMOTES))).toBe(LARGE_EMOTES);
		expect(count('😂'.repeat(LARGE_EMOTES + 1))).toBeUndefined();
		const started = performance.now();
		expect(count('😂'.repeat(20_000))).toBeUndefined();
		expect(count(`<img ${'a '.repeat(20_000)}`)).toBeUndefined();
		expect(performance.now() - started).toBeLessThan(200);
	});
});

test('the style sheet has one size for each count, each smaller than the one before', () => {
	const css = readFileSync(new URL('../styles/stream.css', import.meta.url), 'utf8');
	const sizes = [...css.matchAll(/\[data-emotes='(\d+)'\] \{ --emote: (\d+)px; \}/g)].map(([, step, px]) => [Number(step), Number(px)]);
	expect(sizes.map(([step]) => step)).toEqual(Array.from({ length: LARGE_EMOTES }, (_, index) => index + 1));
	// 15px is the size of chat text.
	for (const [index, [, px]] of sizes.entries()) expect(px).toBeGreaterThan(sizes[index + 1]?.[1] ?? 15);
});

test('a sticker is known by the list, and one of Wabi\'s own by its name alone', () => {
	const list = [{ name: 'seal', type: 'sticker' as const }, { name: 'both', type: 'sticker' as const }, { name: 'both', type: 'emoji' as const }, { name: 'wave' }];
	expect(['seal', 'both', 'wave', 'gone'].map((name) => isSticker(name, list))).toEqual([true, false, false, false]);
	expect(isSticker('twemoji_hear-no-evil', [])).toBe(true);
	const own = { id: 's', name: 'twemoji_hear-no-evil', url: '/stickers/hear-no-evil.png', type: 'sticker' } as never;
	expect(detectMessageKind(':twemoji_hear-no-evil:', [own]).type).toBe('emoji');
});
