import { afterAll, beforeAll, expect, test } from 'bun:test';

const attributes = new Map<string, string>();
const saved = { document: globalThis.document, getComputedStyle: globalThis.getComputedStyle };

beforeAll(() => {
	const root = {
		style: { setProperty() {}, removeProperty() {} },
		dataset: {},
		classList: { add() {}, remove() {}, toggle() {} },
		setAttribute: (name: string, value: string) => { attributes.set(name, value); },
		removeAttribute: (name: string) => { attributes.delete(name); }
	};
	globalThis.document = {
		documentElement: root,
		getElementById: () => ({ textContent: '', remove() {} })
	} as unknown as Document;
	globalThis.getComputedStyle = (() => ({ getPropertyValue: () => '' })) as unknown as typeof getComputedStyle;
});
afterAll(() => { Object.assign(globalThis, saved); });

// The app shell reads currentTheme for as long as it is shown, and it starts after the watcher.
// GOOD TEST. Caught: after a rewrite of the themes, a chosen theme no longer showed at once.
//   Fixed in e9377a8bc.
test('a chosen theme applies at once while another component watches currentTheme', async () => {
	const { watchThemeChanges } = await import('./initTheme');
	const { currentTheme, themeStore } = await import('./themeStore');
	const stopWatching = watchThemeChanges();
	const stopShell = currentTheme.subscribe(() => {});
	try {
		for (const id of ['light', 'blue', 'forest']) {
			themeStore.setThemeId(id);
			expect(attributes.get('data-theme')).toBe(id);
		}
	} finally { stopShell(); stopWatching(); }
});
