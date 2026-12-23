import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { pageTop } from './pageTop';

const g = globalThis as { document?: unknown; getComputedStyle?: unknown };
const saved = { document: g.document, getComputedStyle: g.getComputedStyle };
afterEach(() => Object.assign(g, saved));

describe('where the page starts', () => {
	test('at the top in a browser, below its own title bar on the desktop', () => {
		g.getComputedStyle = () => ({ getPropertyValue: () => '36px' });
		g.document = { documentElement: { dataset: {} } };
		expect(pageTop()).toBe(0);
		g.document = { documentElement: { dataset: { desktopShell: 'true' } } };
		expect(pageTop()).toBe(36);
	});

	// Regression: a tall menu near the top of the desktop window lost its heading under the title bar.
	test('everything placed against the window counts from there', () => {
		for (const file of ['context-menu/ContextMenu', 'UserPopoutImpl', 'PrivacyPopover', 'ui/Tooltip', 'message/ReactionPickerPopover']) {
			expect(readFileSync(new URL(`./components/${file}.svelte`, import.meta.url), 'utf8'), file).toContain('pageTop()');
		}
	});
});
