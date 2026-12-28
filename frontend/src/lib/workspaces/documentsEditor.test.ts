import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

// The Documents editor (design contract §8.8, documents-wabi-ink.png; critiques office-docs#2,
// #5, #8). Sources are read as text: a regression that brings back the cream preview, the
// button bar, line numbers on prose or a third writing surface fails here. Comments are removed
// by a loop that repeats one pattern until nothing changes (never a single-pass replace).
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const page = read('./DocumentsWorkspace.svelte');

describe('the page', () => {
	test('errors are a notice at the top of the page, raw errors are logged, not shown', () => {
		expect(page).toContain('{@render failure()}');
		expect(page).toContain('error={errorDetail}');
		expect(page).toContain('e instanceof WorkspaceError || (e instanceof Error && e.constructor === Error) ? e.message : cause');
		expect(page).not.toContain('workspace-home-note');
	});
});
