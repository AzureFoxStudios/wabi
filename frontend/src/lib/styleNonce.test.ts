import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const g = globalThis as { document?: unknown };
const saved = g.document;
afterEach(() => { g.document = saved; });
const src = fileURLToPath(new URL('..', import.meta.url));
const files = [...new Bun.Glob('**/*.{ts,svelte}').scanSync(src)].filter((file) => !file.endsWith('.test.ts'));

describe("sheets made while the app runs carry the page's key", () => {
	test('a new sheet has the key the page came with', async () => {
		const added: Array<{ id: string; nonce: string }> = [];
		g.document = {
			querySelector: () => ({ nonce: 'one-time' }),
			getElementById: () => null,
			createElement: () => ({ id: '', nonce: '' }),
			head: { appendChild: (element: { id: string; nonce: string }) => added.push(element) }
		};
		const { styleSheet } = await import('./styleNonce');
		styleSheet('panel-colors');
		expect(added).toEqual([{ id: 'panel-colors', nonce: 'one-time' }]);
	});

	// Regression: on the desktop the content policy dropped every other sheet, so the note and code
	// editors had none of their own layout (a stray cursor, a frame round the page).
	test('nothing in the app adds one without it', () => {
		const bare = files.filter((file) => /createElement\(['"]style['"]\)/.test(readFileSync(`${src}${file}`, 'utf8')));
		// The print page is a window of its own, which takes on the policy of the page that opened it.
		expect(bare.sort()).toEqual(['lib/styleNonce.ts', 'lib/workspaces/present/files.ts']);
		for (const file of bare) expect(readFileSync(`${src}${file}`, 'utf8'), file).toContain('styleNonce()');
		const editors = files.filter((file) => /new EditorView\(/.test(readFileSync(`${src}${file}`, 'utf8')));
		expect(editors.length).toBeGreaterThan(0);
		for (const file of editors) expect(readFileSync(`${src}${file}`, 'utf8'), file).toContain('EditorView.cspNonce.of(styleNonce())');
	});

	// scripts/build-tauri.mjs also bundles this editor by itself, without SvelteKit's aliases: a
	// `$lib` import there passes the type check and then fails the desktop build.
	test('the editor bundled by itself for the desktop imports by relative path', () => {
		expect(readFileSync(`${src}lib/editor/CodeMirrorEditor.svelte`, 'utf8')).not.toMatch(/from ['"]\$(lib|app|env)\b/);
		expect(readFileSync(`${src}lib/styleNonce.ts`, 'utf8')).not.toMatch(/from ['"]\$/);
	});
});
