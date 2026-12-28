import { afterAll, beforeAll, expect, test } from 'bun:test';

const attributes = new Map<string, string>();
/** R for every style read, W for every style written, in order. */
let styleWork = '';
let paints = 0;
const saved = { document: globalThis.document, getComputedStyle: globalThis.getComputedStyle };

beforeAll(() => {
	const root = {
		style: { setProperty() { styleWork += 'W'; }, removeProperty() {} },
		dataset: {},
		classList: { add() {}, remove() {}, toggle() {} },
		setAttribute: (name: string, value: string) => { attributes.set(name, value); if (name === 'data-theme') paints++; },
		removeAttribute: (name: string) => { attributes.delete(name); }
	};
	globalThis.document = {
		documentElement: root,
		getElementById: () => ({ textContent: '', remove() {} })
	} as unknown as Document;
	globalThis.getComputedStyle = (() => ({ getPropertyValue: () => { styleWork += 'R'; return '#123456'; } })) as unknown as typeof getComputedStyle;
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

// In turns, every read made the browser work out the styles of the whole page again: 45 times for one theme.
test('applying a theme reads the styles in one go', async () => {
	const { applyTheme } = await import('./themeManager');
	const { THEMES } = await import('./themes');
	styleWork = '';
	applyTheme(THEMES.forest);
	expect(styleWork.match(/R+/g)).toHaveLength(1);
	expect(styleWork).toMatch(/^W+R{30,}W+$/);
});

test('a setting beside the theme does not paint the theme again, and everything that is paint does', async () => {
	const { watchThemeChanges } = await import('./initTheme');
	const { setAmbientState, setScenery, themeStore } = await import('./themeStore');
	const stop = watchThemeChanges();
	try {
		themeStore.setThemeId('forest');
		paints = 0;
		for (const crtDistortion of [0.1, 0.2, 0.3]) setAmbientState({ crtDistortion });
		expect(paints).toBe(0);
		setScenery('plain');
		expect(paints).toBe(1);
		themeStore.setThemeId('blue');
		expect(paints).toBe(2);
		expect(attributes.get('data-theme')).toBe('blue');
	} finally { stop(); }
});
