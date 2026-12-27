import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const eagerImports = (source: string) => [...source.matchAll(/^\s*import\s+(?:[\w{},\s]+from\s+)?'([^']+)'/gm)].map((match) => match[1]);

describe('visual effects download when someone switches one on', () => {
	test('nothing every visitor loads pulls in an effect', () => {
		const everyone = [...eagerImports(read('../../routes/+layout.svelte')), ...eagerImports(read('./LocalVisualEffectsHost.svelte'))];
		expect(everyone.length).toBeGreaterThan(10);
		expect(everyone.filter((path) => /AmbientBackground|LookScene|sceneRenderer|MouseFeeler\.svelte|built-in|registry/.test(path))).toEqual([]);
	});

	test('the page where a background is picked lists them even if none was ever on', () => {
		expect(eagerImports(read('./EffectsTab.svelte'))).toContain('./built-in');
		expect(eagerImports(read('./AmbientBackground.svelte'))).toContain('./built-in');
	});
});
