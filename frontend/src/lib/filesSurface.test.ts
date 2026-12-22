import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { inEnglish } from './i18n/sourceEnglish';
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
const files = inEnglish(rawFiles);
const viewer = readRaw('./components/lore/LoreFileViewer.svelte');
const styleOf = (source: string) => stripComments(source.slice(source.indexOf('<style>')));
const markupOf = (source: string) => source.slice(source.indexOf('</script>'), source.indexOf('<style>'));

type Section = Record<string, string>;
const section = (locale: unknown): Section => (locale as { files_ws: Section }).files_ws;
const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe('Files: row A belongs to the masthead', () => {
	test('the page registers Files with the masthead and one primary Upload action', () => {
		expect(rawFiles).toContain("const HEADER_OWNER = 'files-workspace';");
		expect(rawFiles).toContain("setStageHeader(HEADER_OWNER, { view: 'files'");
		expect(rawFiles).toContain('onDestroy(() => clearStageHeader(HEADER_OWNER));');
		expect(files).toMatch(/id: 'upload',[\s\S]*?variant: 'primary',/);
		// A phone shows the same action as an icon (Notes does the same with "New note").
		expect(files).toContain('iconOnly: $isMobile');
		// The visible words change while uploading, but the control keeps its name.
		expect(files).toContain("accessibleName: 'Upload'");
	});

	test('no second header band: no in-page title, subtitle or heading icon', () => {
		const markup = markupOf(files);
		expect(markup).not.toMatch(/class="files-header|class="files-heading/);
		expect(markup).not.toContain('files_ws.title');
		expect(markup).not.toContain('files_ws.subtitle');
		expect(markup).not.toContain('Browse and share files across');
	});

	test('a read-only mirror is the only scope tag, and it hides Upload', () => {
		expect(files).toContain("label: 'Mirror of {host}'");
		expect(rawFiles).toContain('canUpload = $derived(spacesLoaded && !spacesError && selectedChannelId !== null && !scopeAll && !isMirror && guestMayChangeLoreFiles($currentUser, guestFiles))');
	});
});

describe('Files: one folder at a time, one scope control', () => {
	test('Upload and drag-and-drop write to the folder being looked at, never a guessed one', () => {
		expect(rawFiles).toContain('session.startUploads(channelId, currentFolder, fileList, { readOnly: isMirror })');
		expect(rawFiles).toContain('let canDrop = $derived(!isMirror && !scopeAll);');
	});

	test('"All spaces" is an option of the space picker, not a second checkbox', () => {
		expect(rawFiles).toContain('const ALL_SPACES');
		expect(markupOf(rawFiles)).not.toContain('type="checkbox"');
		expect(files).toMatch(/label: 'All spaces'/);
	});

	test('the list and the preview take turns below 640px; the list keeps its place', () => {
		expect(rawFiles).toContain('const NARROW_BELOW = 640;');
		expect(rawFiles).toContain('hidden={narrow && showPreview}');
		expect(styleOf(rawFiles)).toMatch(/\.files-list\[hidden\] \{\s*display: none;/);
		expect(files).toContain('onclick={clearPreview}');
		expect(files).toContain("'Files'");
	});

	test('the old nested tree is gone: no LoreFileTree, no emoji icons', () => {
		expect(rawFiles).not.toContain('LoreFileTree');
		expect(rawFiles).not.toContain('LoreTreeNode');
	});
});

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

	test('every async surface has its own words: loading, empty and failed', () => {
		for (const key of ['loading_spaces', 'loading_files', 'loading_preview', 'searching_all', 'folder_empty_title', 'no_spaces', 'no_matches', 'spaces_failed', 'files_failed', 'search_failed', 'preview_failed']) {
			expect(rawFiles).toContain(`files_ws.${key}`);
		}
		expect(rawFiles).toContain('<LoadLine');
		expect(rawFiles).toContain('<Skeleton');
	});

	test('a reload after an upload does not blank a list that is already showing', () => {
		expect(rawFiles).toContain('loading && !files.length');
	});

	test('a phone gets 44px+ targets and a touch device 52px rows', () => {
		const css = styleOf(rawFiles);
		expect(css).toMatch(/\.narrow \.files-row,\s*\.narrow \.files-crumbs \{\s*min-height: 48px;/);
		expect(css).toMatch(/@media \(pointer: coarse\) \{\s*\.files-row,\s*\.narrow \.files-row \{\s*min-height: 52px;/);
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

	test('chrome uses the Icon registry: no emoji and no text glyphs', () => {
		const markup = markupOf(rawFiles);
		expect(markup).not.toMatch(/\p{Extended_Pictographic}/u);
		for (const glyph of ['↑', '✓', '⚠', '⊘', '×', '✕', '…</span>', '▶', '▼']) expect(markup).not.toContain(glyph);
		expect(markup).toContain('<Icon name=');
	});

	test('selection is a raised fill with a sig glyph, never a left bar', () => {
		const css = styleOf(rawFiles);
		expect(css).toMatch(/\.files-row\.selected \{\s*background: var\(--w-raise\);/);
		expect(css).toMatch(/\.files-row\.selected > :global\(svg:first-child\) \{\s*color: var\(--w-sig\);/);
		expect(css).not.toMatch(/border-left|border-inline-start/);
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

	test('the words a person reads', () => {
		expect(section(en).upload).toBe('Upload');
		expect(section(en).all_spaces).toBe('All spaces');
		expect(section(en).folder_empty_title).toBe('This folder is empty');
		expect(section(en).sum_failed).toBe('{count} need attention');
	});
});
