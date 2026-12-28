import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import en from './i18n/locales/en.json';
import es from './i18n/locales/es.json';
import th from './i18n/locales/th.json';

// Files (design contract §7.23 row A, §7.11, §7.16, §8.12). Sources are read as text: a regression
// that brings back the second header band, the nested tree, a legacy colour, an emoji or text glyph
// in chrome, or a raw error on screen fails here. Styles are compared with comments removed by a
// loop that repeats one pattern until nothing changes (never a single-pass replace).
const readRaw = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const stripComments = (source: string) => {
	let previous = '';
	let current = source;
	while (current !== previous) {
		previous = current;
		current = current.replace(/\/\*[\s\S]*?\*\//, '');
	}
	return current;
};
const rawFiles = readRaw('./components/FilesWorkspace.svelte');
const viewer = readRaw('./components/lore/LoreFileViewer.svelte');
const styleOf = (source: string) => stripComments(source.slice(source.indexOf('<style>')));
const markupOf = (source: string) => source.slice(source.indexOf('</script>'), source.indexOf('<style>'));

type Section = Record<string, string>;
const section = (locale: unknown): Section => (locale as { files_ws: Section }).files_ws;
const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe('Files: truth and real states', () => {
	test('the session\'s raw error text is logged by Notice, never rendered', () => {
		const markup = markupOf(rawFiles);
		for (const name of ['spacesError', 'spacesWarning', 'loadError', 'previewError', 'globalSearchError', 'globalSearchWarning']) {
			const asProp = markup.split(`error={${name}}`).length - 1;
			const anywhere = markup.split(`{${name}}`).length - 1;
			expect(asProp).toBeGreaterThan(0);
			// Every interpolation of the raw string is the value of Notice's `error` prop (which logs it);
			// none is a text node. (Counts, not toContain, so a failure does not print the whole file.)
			expect(anywhere).toBe(asProp);
		}
	});

	test('the text preview is the shared viewer with its header handed to the page', () => {
		expect(rawFiles).toMatch(/<LoreFileViewer[\s\S]*?hostedHeader[\s\S]*?\/>/);
		// Defaults to the old behaviour, so the Lore screens that share the viewer are unchanged.
		expect(viewer).toContain('hostedHeader = false');
		expect(viewer).toContain('{#if !hostedHeader}');
	});
});

describe('Files: draws only with roles', () => {
	test('no legacy colour names, raw colours, system-ui, glass or gradients', () => {
		const css = styleOf(rawFiles);
		expect(css).not.toMatch(/--surface-|--text-|--accent-primary|--border-subtle|--bg-|--shadow-|-rgb\b|rgba?\(|hsla?\(/);
		expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
		expect(css).not.toMatch(/(?:^|[\s:,(])(?:white|black)(?=[\s;,)!])/m);
		expect(css).not.toMatch(/system-ui|backdrop-filter|linear-gradient|radial-gradient|transition:\s*all/);
		expect(css).toMatch(/var\(--w-line\)/);
	});
});

describe('Files: every string exists in every language', () => {
	// Dynamic keys the source builds (`files_ws.job_${status}`, `sum_${part}`, the _one/_many pairs).
	const DYNAMIC = [
		...['pending', 'uploading', 'done', 'error', 'conflict', 'cancelled'].map((s) => `job_${s}`),
		...['done', 'failed', 'pending'].map((s) => `sum_${s}`),
		'items_one', 'items_many', 'matches_one', 'matches_many'
	];
	const used = [...new Set([...rawFiles.matchAll(/['"`]files_ws\.([a-z][a-z0-9_]*)['"`]/g)].map((m) => m[1]).concat(DYNAMIC))].sort();

	test('the scan finds the keys (sanity)', () => {
		expect(used.length).toBeGreaterThan(40);
		expect(used).toContain('upload');
		expect(used).toContain('sum_failed');
	});

	for (const [name, locale] of Object.entries({ en, es, th })) {
		test(`every key has ${name} text`, () => {
			const missing = used.filter((key) => typeof section(locale)[key] !== 'string' || section(locale)[key].trim() === '');
			expect(missing).toEqual([]);
		});
	}

	test('translations keep the same {placeholders} as English', () => {
		const wrong: string[] = [];
		for (const key of used) {
			for (const [name, locale] of Object.entries({ es, th })) {
				const a = placeholders(section(en)[key] ?? '');
				const b = placeholders(section(locale)[key] ?? '');
				if (a.join() !== b.join()) wrong.push(`${name}.${key}: {${b}} vs {${a}}`);
			}
		}
		expect(wrong).toEqual([]);
	});
});
