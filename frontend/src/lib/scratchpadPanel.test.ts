import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';

mock.module('$app/environment', () => ({ browser: true, building: false, dev: false }));
const storage = new Map<string, string>();
// The phone flag follows a media query; the test turns the phone on and off here.
let phone = false;
const listeners = new Set<(event: { matches: boolean }) => void>();
const matchMedia = (query: string) => ({
	get matches() { return phone && query === '(max-width: 768px)'; },
	addEventListener: (_: string, listener: (event: { matches: boolean }) => void) => void listeners.add(listener),
	removeEventListener: (_: string, listener: (event: { matches: boolean }) => void) => void listeners.delete(listener)
});
const setPhone = (on: boolean) => {
	phone = on;
	for (const listener of listeners) listener({ matches: on });
};
Object.assign(globalThis, {
	localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => void storage.set(key, value), removeItem: (key: string) => void storage.delete(key) },
	document: { documentElement: { dataset: {} } },
	window: { location: { origin: 'http://localhost' }, innerWidth: 1400, innerHeight: 900, matchMedia, addEventListener() {}, removeEventListener() {} }
});
const pad = await import('./scratchpadPanel');
const dock = await import('./layoutStoreRightPanel');
const state = await import('./layoutStoreStates');
const { floatingPanel, isFloating, moveFloating } = await import('./windowing/floatingPanelStore');
const ID = pad.SCRATCHPAD_PANEL;

beforeEach(() => {
	pad.stowScratchpad();
	dock.unpinPanel();
	dock.dockCanPin.set(true);
	setPhone(false);
	state.stubStrip.set(['users', 'dms']);
});

describe('the Scratchpad out of its tray', () => {
	test('the shortcut floats it and puts it away, leaving the rail as it was', () => {
		pad.toggleScratchpad();
		expect(isFloating(ID)).toBe(true);
		expect(get(pad.scratchpadOut)).toBe(true);
		pad.toggleScratchpad();
		expect(isFloating(ID)).toBe(false);
		expect(get(pad.scratchpadOut)).toBe(false);
		expect(get(state.stubStrip)).toEqual(['users', 'dms']);
	});

	test('a stub the person added stays when the pad is put away', () => {
		dock.addStub(ID);
		pad.toggleScratchpad();
		pad.toggleScratchpad();
		expect(get(state.stubStrip)).toContain(ID);
	});

	test('it comes back where it last floated', () => {
		pad.openScratchpad();
		const place = { x: 200, y: 180, width: 420, height: 360 };
		moveFloating(ID, place);
		pad.toggleScratchpad();
		pad.toggleScratchpad();
		expect(floatingPanel(ID)?.rect).toEqual(place);
	});

	// Regression: from a narrow dock near the edge of the window it hung off the side.
	test('lifted from the tray it is wholly on the page', () => {
		pad.floatScratchpad({ x: 1300, y: 860 });
		const { x, y, width, height } = floatingPanel(ID)!.rect;
		expect(x + width).toBeLessThanOrEqual(1400);
		expect(y + height).toBeLessThanOrEqual(900);
	});

	test('pinned or peeked counts as out, so the tray never opens a second editor of the note', () => {
		dock.pinPanel(ID);
		expect(get(pad.scratchpadOut)).toBe(true);
		pad.toggleScratchpad();
		expect(isFloating(ID)).toBe(true);
		expect(dock.pinnedIds()).not.toContain(ID);
		pad.stowScratchpad();
		expect(get(pad.scratchpadOut)).toBe(false);
	});

	test('on a phone it opens as a sheet and the shortcut closes it', () => {
		setPhone(true);
		pad.toggleScratchpad();
		expect(isFloating(ID)).toBe(false);
		expect(get(pad.scratchpadOut)).toBe(true);
		pad.toggleScratchpad();
		expect(get(pad.scratchpadOut)).toBe(false);
	});

	test('only the summons asks for the caret, once', () => {
		pad.openScratchpad();
		expect(pad.takeCaret()).toBe(true);
		expect(pad.takeCaret()).toBe(false);
	});
});
