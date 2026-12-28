// Run from frontend with bun run scripts/expressions-benchmark.ts.
// Measures lookups and matcher construction. Browser layout is measured separately.
import assert from 'node:assert/strict';
import catalog from '../static/openmoji/emojis.json';
import type { Emoji } from '../src/lib/socket-types';
import { standardEmoji, standardNames, suggestEmotes } from '../src/lib/emojiShortcodes';
import { filterEmojiLibrary } from '../src/lib/emoji-library';
import { filterReactionEmojis } from '../src/lib/reactionEmojiOptions';
import { chatExpressionProvider } from '../src/lib/suggestions/providers';
import { gridWindow } from '../src/lib/suggestions/grid';

const builtIn = catalog as Emoji[];
const generate = (type: 'emoji' | 'sticker', count: number) => Array.from({ length: count }, (_, i): Emoji => {
	const name = (type === 'emoji' ? 'emote' : 'sticker') + '_' + String(i).padStart(5, '0');
	return { id: 'emo_' + name, isCustom: true, source: 'custom', name, type, category: 'My pack', url: '/uploads/' + name + '.webp' };
});
const custom = generate('emoji', 10000);
const stickers = generate('sticker', 10000);
const all = [...builtIn, ...custom, ...stickers];
const names = new Set(builtIn.flatMap(item => standardNames(item.id)));
assert.equal(standardEmoji('joy'), '😂');
const times: Record<string, { cold: number; p50: number; p95: number; worst: number }> = {};
const round = (ms: number) => Math.round(ms * 1000) / 1000;
function measure(name: string, run: (n: number) => void) {
	const once = (n: number) => { const start = performance.now(); run(n); return performance.now() - start; };
	const cold = once(9999);
	for (let i = 0; i < 8; i++) once(i);
	const samples = Array.from({ length: 120 }, (_, n) => once((n * 4999) % 10000)).sort((a, b) => a - b);
	times[name] = { cold: round(cold), p50: round(samples[59]), p95: round(samples[113]), worst: round(samples.at(-1)!) };
}
measure('inline', i => assert.equal(suggestEmotes(custom[i].name, all)[0]?.id, custom[i].id));
measure('stickerCompletion', i => assert.equal(chatExpressionProvider({
	before: ':' + stickers[i].name, atEnd: true, catalog: all, hint: () => '',
	mentions: () => ({ tokenStart: -1, suggestions: [] })
})?.items[0]?.label, ':sticker/' + stickers[i].name + ':'));
measure('picker', i => assert.equal(filterEmojiLibrary(all, { mode: 'emoji', collection: 'all', query: custom[i].name })[0]?.id, custom[i].id));
measure('stickerSearch', i => assert.equal(filterEmojiLibrary(all, { mode: 'sticker', collection: 'all', query: stickers[i].name })[0]?.id, stickers[i].id));
measure('reactionSearch', () => assert.equal(filterReactionEmojis(all, 'joy', 'all')[0]?.id, '1F602'));
measure('broadStickerSearch', () => assert.equal(filterEmojiLibrary(all, { mode: 'sticker', collection: 'all', query: 'st' }).length, stickers.length));
const grid = gridWindow(all.length, 9, 50, 6700, 360);
console.log(JSON.stringify({
	builtIn: builtIn.length, named: builtIn.filter(item => standardNames(item.id).length > 0).length,
	aliases: names.size, custom: custom.length, stickers: stickers.length, renderedCells: grid.end - grid.start,
	iterations: 120, milliseconds: times
}, null, 2));
