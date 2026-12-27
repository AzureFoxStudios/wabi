import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { inEnglish } from './i18n/sourceEnglish';

// Activity and Following (design contract §8.11, §7.16; critique mobile#8). Sources are read as
// text: a regression that brings back the second header band, boxed cards, a bar for unread, the
// duplicated Friends panel or legacy colours fails here. Styles are compared with comments
// removed by a loop that repeats one pattern until nothing changes (never a single-pass replace).
const read = (path: string) => inEnglish(readFileSync(new URL(path, import.meta.url), 'utf8'));
const stripComments = (source: string) => {
	let previous = '';
	let current = source;
	while (current !== previous) {
		previous = current;
		current = current.replace(/\/\*[\s\S]*?\*\//, '');
	}
	return current;
};
const center = read('./components/NotificationsCenter.svelte');
const following = read('./components/FollowingFeed.svelte');
const styleOf = (source: string) => stripComments(source.slice(source.indexOf('<style>')));

describe('both surfaces draw only with roles', () => {
	test('no legacy colour names, raw colours or glass', () => {
		for (const source of [center, following]) {
			const css = styleOf(source);
			expect(css).not.toMatch(/--surface-|--text-heading|--text-secondary|--accent-primary|--border-subtle|--shadow-|-rgb\b|rgba?\(/);
			expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
			expect(css).not.toMatch(/backdrop-filter|linear-gradient/);
		}
	});

	test('Following keeps its tools with honest words', () => {
		expect(following).toContain('Previews of the latest messages, held in memory while Wabi is open.');
	});
});
