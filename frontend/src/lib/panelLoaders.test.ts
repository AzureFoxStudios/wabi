import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { panelLoaders, panelProps } from './panelLoaders';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const host = read('./components/WorkspacePanelHost.svelte');

/** Every kind of panel, read from the type itself. */
function panelKinds(): string[] {
	const source = read('./workspacePanels.ts');
	const union = source.match(/export type WorkspacePanelComponentKey\s*=\s*([^;]+);/)?.[1] ?? '';
	return [...union.matchAll(/'([^']+)'/g)].map((match) => match[1]);
}

describe('side panels load when they are shown', () => {
	test('the frame carries only People; every other panel is its own download', () => {
		const eager = [...host.matchAll(/^\s*import\s+(\w+)\s+from\s+'[^']+\.svelte'/gm)].map((match) => match[1]).sort();
		expect(eager).toEqual(['AddonFallbackPanel', 'Icon', 'LoadLine', 'Notice', 'UserListTab']);
	});

	test('no kind of panel is left without a way to load it', () => {
		const kinds = panelKinds();
		expect(kinds.length).toBeGreaterThan(15);
		const drawnByHost = new Set(['users', 'addon-fallback']);
		expect(kinds.filter((kind) => !(kind in panelLoaders) && !drawnByHost.has(kind))).toEqual([]);
	});

	test('panels beside the page keep their compact form', () => {
		expect(panelProps('planner-tasks')).toEqual({ compact: true });
		expect(panelProps('notes')).toEqual({ compact: true });
		expect(panelProps('map')).toEqual({ variant: 'compact' });
		expect(panelProps('media')).toEqual({ variant: 'compact' });
	});

	test('a panel that could not be downloaded says so and can be tried again', () => {
		expect(host).toContain('onretry={');
		expect(read('./panelLoaders.ts')).toMatch(/await entry\.load\(\);\s*arrived\.set/);
	});
});
