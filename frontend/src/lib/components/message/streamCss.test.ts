import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// With a rule loaded that ends in `+ *`, each message that comes makes Chromium style the whole conversation again:
// the star could be anything in it. The same when a `+` stands between the rows of the stream themselves.
const src = fileURLToPath(new URL('../../../', import.meta.url));
const sheets = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((path) => /\.(css|svelte)$/.test(path)).map((path) => {
	const text = readFileSync(src + path, 'utf8');
	const styles = path.endsWith('.css') ? text : [...text.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((found) => found[1]).join('\n');
	const selectors: string[] = styles.replace(/\/\*[\s\S]*?\*\//g, '').match(/[^{};]+(?=\{)/g) ?? [];
	return { path, selectors, scoped: path.endsWith('.svelte') };
});

describe('what a new message makes the browser style', () => {
	test('no rule ends in a star after a + or ~', () => {
		const found = sheets.flatMap(({ path, selectors, scoped }) => selectors
			// Svelte gives a star of its own a class; only a :global() one stays bare.
			.filter((selector) => /[+~]\s*(\*|:not\()/.test(selector.replace(/:has\((?:[^()]|\([^()]*\))*\)/g, '')) && (!scoped || /:global\([^)]*[+~]\s*(\*|:not\()/.test(selector)))
			.map((selector) => `${path}: ${selector.trim()}`));
		expect(found).toEqual([]);
	});

	test('the rows of the stream have no + between them', () => {
		const found = sheets.flatMap(({ path, selectors }) => selectors.filter((selector) => /[+~]\s*\.(message|stream-[a-z-]+)(?![\w-])/.test(selector)).map((selector) => `${path}: ${selector.trim()}`));
		expect(found).toEqual([]);
	});
});
