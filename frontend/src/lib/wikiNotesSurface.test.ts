import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

// Contract: design spec §8.7 (wiki tree, 720 article, ON THIS PAGE, Notes in center stage),
// §7.15 (selection bubble, no shadow), §2 (rules not boxes, ink primary, words over glyphs),
// §5.2 (selection grammar, High Contrast rings), §9.3 (locality once per screen) and critiques
// forum-wiki#3, #5, #10, #11, #12, #16, #17. Sources are read as text so a regression fails
// without a browser. Comments are removed by scanning, never by a regex replace.

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

const wikiCss = read('../styles/components/wiki.css');
const panelCss = read('../styles/surfaces/panel.css');
const readingCss = read('../styles/surfaces/reading.css');
const channel = read('./components/WikiChannel.svelte');
const notes = read('./components/NotesWorkspace.svelte');
const writer = read('./components/WritingEditor.svelte');
// The shared writing page (wiki, Notes and Documents): its look, the bubble and Insert.
const frame = read('./editor/WritingFrame.svelte');
const bubble = read('./editor/SelectionBubble.svelte');
const insertMenu = read('./editor/InsertMenu.svelte');

function withoutComments(source: string, open = '/*', close = '*/'): string {
	let out = '';
	let index = 0;
	while (index < source.length) {
		const start = source.indexOf(open, index);
		if (start < 0) {
			out += source.slice(index);
			break;
		}
		out += source.slice(index, start);
		const end = source.indexOf(close, start + open.length);
		index = end < 0 ? source.length : end + close.length;
	}
	return out;
}

/** The markup part of a Svelte file: no script, no style, no comments. */
function markup(source: string): string {
	let out = withoutComments(source, '<script', '</script>');
	out = withoutComments(out, '<style', '</style>');
	return withoutComments(out, '<!--', '-->');
}

/** The <style> block of a Svelte file, without comments. */
function styles(source: string): string {
	const start = source.indexOf('<style>');
	const end = source.indexOf('</style>', start);
	return start < 0 ? '' : withoutComments(source.slice(start, end));
}

/** The text from a block's HELD FOR marker to the next HELD FOR marker (or the end). */
function heldBlock(css: string, owner: string): string {
	const start = css.indexOf(`HELD FOR ${owner}`);
	if (start < 0) return '';
	const next = css.indexOf('HELD FOR ', start + 9);
	return css.slice(start, next < 0 ? css.length : next);
}

const LEGACY_TOKENS = ['--text-link', '--accent-subtle', '--border-focus', '--status-danger', '--accent-primary', '--surface-', '--text-primary', '--font-size-', '--font-weight-', '--line-height-', '--space-', '--radius-full', '--duration-', '--opacity-', '--color-warning', '--accent-warning'];

/**
 * The only !important allowed: the documented phone rule that keeps a title field at its title
 * size against mobile.css's `input { font-size: 16px !important }` (never under 16px).
 */
const TITLE_FIELD_IMPORTANT = /font-size: max\(16px, var\(--(?:wiki|note)-title-fs\)\) !important;/g;

function expectRolesOnly(css: string, label: string) {
	expect(css, `${label}: raw hex`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
	expect(css, `${label}: rgb()`).not.toMatch(/\brgba?\(/);
	expect(css, `${label}: named white/black`).not.toMatch(/:\s*(white|black)\b/);
	for (const token of LEGACY_TOKENS) expect(css.includes(`var(${token}`), `${label}: ${token}`).toBe(false);
	expect(css, `${label}: transition: all`).not.toMatch(/transition:\s*all\b/);
	expect(css.split(TITLE_FIELD_IMPORTANT).join(''), `${label}: !important`).not.toContain('!important');
}

describe('wiki.css and the HELD blocks draw only with roles and tokens', () => {
	test('no raw colors, legacy tokens, transition: all or !important', () => {
		expectRolesOnly(withoutComments(wikiCss), 'wiki.css');
		expectRolesOnly(withoutComments(heldBlock(panelCss, 'w1-wiki-notes')), 'panel.css block');
		expectRolesOnly(withoutComments(heldBlock(readingCss, 'w1-wiki-notes')), 'reading.css block');
		expectRolesOnly(styles(notes), 'NotesWorkspace styles');
		expectRolesOnly(styles(writer), 'WritingEditor styles');
		expectRolesOnly(styles(frame), 'WritingFrame styles');
		expectRolesOnly(styles(bubble), 'SelectionBubble styles');
		expectRolesOnly(styles(insertMenu), 'InsertMenu styles');
	});

	test('no left bars or accent selection fills (§5.2)', () => {
		for (const [label, css] of [['wiki.css', withoutComments(wikiCss)], ['notes', styles(notes)], ['panel block', withoutComments(heldBlock(panelCss, 'w1-wiki-notes'))]] as const) {
			expect(css, `${label}: border-left bar`).not.toMatch(/border-left:\s*[23]px/);
			expect(css, `${label}: accent-soft selection`).not.toMatch(/selected[^{]*\{[^}]*accent-soft/);
		}
		expect(markup(notes)).not.toContain('border-left-color');
	});
});

describe('WikiChannel (§8.7, forum-wiki#3, #10, #11, #12)', () => {
	test('the wiki loads before its store aliases run, so the first load shows the load line and skeleton', async () => {
		// Regression: `$: isLoading = $wikiLoadingStore` ran before the statement that calls
		// loadWiki() in the same update and kept `false` (a legacy `$:` runs once per update), so a
		// slow first load showed "No pages yet". Checked on the compiled component.
		const { compile } = await import('svelte/compiler');
		const code = compile(channel, { filename: 'WikiChannel.svelte', generate: 'client' }).js.code;
		const statements = code.split('$.legacy_pre_effect(').slice(1);
		const at = (needle: string) => statements.findIndex((statement) => statement.slice(0, 600).includes(needle));
		const load = at('loadWiki(');
		expect(load).toBeGreaterThanOrEqual(0);
		for (const alias of ['$.set(isLoading, $wikiLoadingStore())', '$.set(allPages, $wikiPagesStore())', '$.set(error, $wikiErrorStore())']) {
			expect(at(alias), alias).toBeGreaterThan(load);
		}
		expect(at('$.set(allRevisions, $wikiRevisionsStore())')).toBeGreaterThan(at('loadRevisions('));
	});
});

describe('NotesWorkspace in center stage (§8.7, forum-wiki#16)', () => {
	const html = markup(notes);
	const page = html.slice(0, html.indexOf('{#if settingsOpen}'));

	test('one creation control: row A on center stage, the list tools only where there is no row A', () => {
		expect(notes).toContain("setStageHeader(HEADER_OWNER, { view: 'notes'");
		// Row A belongs to the center-stage instance only, never to one in the companion panel.
		expect(notes).toContain("node.closest('.right-panel, .right-panel-zone') === null");
		expect(notes).not.toContain('untrack(() => showHeader && !compact)');
		expect(notes).toContain("scope: $_('locality.only_you_device')");
		expect(notes).toContain("id: 'new-note'");
		expect(page).toContain('{#if !ownsHeader}');
		expect(page).not.toContain('Create your first note');
		expect(page.match(/onclick=\{createNote\}/g)?.length ?? 0).toBe(1);
	});

	test('notices never show a raw Error.message; the failure is only logged', () => {
		expect(notes).not.toMatch(/\.message\b/);
		expect(page).toContain('<Notice title={error} error={errorDetail}');
		expect(notes).toContain('noteProblem(failure,');
	});
});

describe('wiki and notes: declined links and focus after navigation', () => {
	test('declining the discard also declines a pending deep link, so it never opens later on its own', () => {
		expect(channel).toContain('function afterDiscard(leave: () => void, onDecline?: () => void): boolean {');
		expect(channel).toMatch(/if \(!discard\) \{\s*onDecline\?\.\(\);\s*return;\s*\}/);
		// The deep-link handoff passes a decline handler that clears the same pending link.
		expect(channel).toMatch(/afterDiscard\(\s*\(\) => \{ openPage\(hit\); if \(peekPendingNav\(\) === pending\) clearPendingNav\(\); \},[\s\S]{0,200}?\(\) => \{ if \(peekPendingNav\(\) === pending\) clearPendingNav\(\); \}\)/);
	});
});
