import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';

mock.module('$app/environment', () => ({ browser: true, building: false, dev: false }));
const storage = new Map<string, string>();
Object.assign(globalThis, {
	localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => void storage.set(key, value), removeItem: (key: string) => void storage.delete(key) },
	document: { documentElement: { dataset: {} } },
	window: { location: { origin: 'http://localhost' }, innerWidth: 1400, innerHeight: 900, addEventListener() {}, removeEventListener() {} }
});
const floats = await import('./floatingPanelStore');
const dock = await import('$lib/layoutStoreRightPanel');
const state = await import('$lib/layoutStoreStates');
const { fitRect, resizeRect, MIN_PANEL_WIDTH } = await import('./snapMath');
const { holdPanel, leavePanel } = await import('./panelLeave');

const KEY = 'wabi.floatingPanels.v1';
const ids = () => get(floats.floatingPanels).map((panel) => panel.id);
const rect = { x: 100, y: 100, width: 400, height: 500 };

beforeEach(() => {
	for (const id of ids()) floats.closeFloating(id);
	storage.clear();
	dock.unpinPanel();
	dock.dockCanPin.set(true);
	state.dockStackLimit.set(3);
	state.stubStrip.set(['users', 'dms', 'notes']);
	(globalThis.window as { innerWidth: number }).innerWidth = 1400;
});

const strip = (left: number) => Object.assign(globalThis.document, { querySelector: () => ({ getBoundingClientRect: () => ({ left, width: 44 }) }) });
const across = () => { const { x, width } = floats.getWorkArea(); return [x, width]; };
const noStrip = () => { delete (globalThis.document as { querySelector?: unknown }).querySelector; };

test('a panel may go up to the strip of stubs, also where the server rail stands behind it', () => {
	strip(1356);
	expect(across()).toEqual([0, 1356]);
	strip(1356 - 84);
	expect(across()).toEqual([0, 1272]);
	strip(84);
	expect(across()).toEqual([128, 1272]);
	noStrip();
	expect(across()).toEqual([0, 1400]);
});

describe('servers on the left, tabs on the right', () => {
	const at = (id: string) => { const { x, width } = floats.floatingPanel(id)!.rect; return [x, width]; };
	beforeEach(() => { strip(1356); floats.keepClearOfServers(84, 0); });
	afterEach(() => { noStrip(); floats.keepClearOfServers(0, 0); });

	test('a panel that fills a part of the window leaves the servers free', () => {
		expect(across()).toEqual([84, 1272]);
		floats.openFloating('users', rect);
		for (const [zone, place] of [['left', [84, 636]], ['top-left', [84, 636]], ['maximize', [84, 1272]], ['right', [720, 636]]] as const) {
			floats.snapFloating('users', zone);
			expect(at('users')).toEqual([...place]);
		}
	});

	test('a hand may pull one over the servers, and there it stays until it is sent somewhere', () => {
		floats.openFloating('users', rect);
		floats.moveFloating('users', { ...rect, x: 10 });
		floats.refitFloating();
		expect(at('users')).toEqual([10, 400]);
		floats.snapFloating('users', 'right');
		floats.restoreFloating('users');
		expect(at('users')).toEqual([84, 400]);
	});

	test('the servers come, go or change sides: what fills a part of the window goes along', () => {
		floats.openFloating('users', rect);
		floats.snapFloating('users', 'left');
		floats.keepClearOfServers(0, 0);
		expect(at('users')).toEqual([0, 678]);
		// On the side of the tabs they stand behind them.
		strip(1272);
		floats.keepClearOfServers(0, 84);
		expect(at('users')).toEqual([0, 636]);
		strip(0);
		expect(across()).toEqual([44, 1272]);
	});
});

describe('a panel is in one place', () => {
	test('floating a pinned panel takes it out of the dock and leaves the other pins', () => {
		dock.pinPanel('users');
		dock.pinPanel('notes');
		expect(dock.floatPanel('users', rect)).toBe(true);
		expect(dock.pinnedIds()).toEqual(['notes']);
		expect(ids()).toEqual(['users']);
	});

	test('floating the only pin, or the panel being peeked, closes the companion', () => {
		dock.pinPanel('users');
		dock.floatPanel('users');
		expect(get(state.rightPanelMode)).toBe('none');
		dock.peekPanel('notes');
		dock.floatPanel('notes');
		expect(get(state.rightPanelMode)).toBe('none');
	});

	test('a held peek over a pin that has no room gives the panel up and keeps the pin', () => {
		dock.pinPanel('users');
		dock.dockCanPin.set(false);
		dock.openPanelFromRail('notes');
		expect(get(dock.peekHeld)).toBe(true);
		dock.floatPanel('notes');
		expect(get(dock.peekHeld)).toBe(false);
		expect(dock.pinnedIds()).toEqual(['users']);
	});

	test('every way of asking for a floating panel brings its window forward instead of opening a second one', () => {
		dock.floatPanel('users');
		dock.floatPanel('notes');
		for (const ask of [dock.openPanelFromRail, dock.pinPanel, dock.openRightPanel, dock.setDisplayedPanel]) {
			floats.raiseFloating('notes');
			ask('users');
			expect(get(floats.frontPanelId)).toBe('users');
			expect(get(floats.focusRequest)?.id).toBe('users');
			expect(get(state.rightPanelMode)).toBe('none');
			expect(ids()).toEqual(['users', 'notes']);
		}
	});

	test('resting on the stub of a floating panel does nothing', () => {
		dock.floatPanel('users');
		dock.peekPanelFromRail('users');
		expect(get(state.rightPanelMode)).toBe('none');
	});

	test('it has a stub on the rail, which is how it is found again', () => {
		state.stubStrip.set(['users']);
		dock.floatPanel('notes');
		expect(get(state.stubStrip)).toEqual(['users', 'notes']);
	});

	test('docking pins it again, and a pin restored from the saved layout wins over a window', () => {
		dock.floatPanel('users');
		dock.dockPanel('users');
		expect(ids()).toEqual([]);
		expect(dock.pinnedIds()).toEqual(['users']);
		dock.unpinPanel();
		dock.floatPanel('users');
		// applyWorkspaceToRuntime sets these directly.
		state.rightPanelMode.set('pinned');
		state.pinnedPanelId.set('users');
		expect(ids()).toEqual([]);
	});
});

describe('stacking', () => {
	test('raising changes what is in front, never the order panels are mounted in', () => {
		floats.openFloating('users', rect);
		floats.openFloating('notes', rect);
		floats.raiseFloating('users');
		expect(ids()).toEqual(['users', 'notes']);
		expect(get(floats.frontPanelId)).toBe('users');
	});
});

describe('unsaved words in a panel', () => {
	const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
	const holding = (id: string) => {
		const work = { asked: 0, dirty: true, answer: false };
		return { work, stop: holdPanel(id, { dirty: () => work.dirty, ask: async () => { work.asked += 1; return work.answer; } }) };
	};

	test('floating and docking ask once, stay on no, and go on yes', async () => {
		dock.pinPanel('code');
		const { work, stop } = holding('code');
		// A drag asks for the window on every move of the pointer.
		expect([dock.floatPanel('code', rect), dock.floatPanel('code', rect)]).toEqual([false, false]);
		await settled();
		expect(work.asked).toBe(1);
		expect(ids()).toEqual([]);
		expect(dock.pinnedIds()).toEqual(['code']);
		work.answer = true;
		dock.floatPanel('code', rect);
		await settled();
		expect(floats.floatingPanel('code')?.rect).toEqual(rect);
		stop();

		const floating = holding('code');
		dock.dockPanel('code');
		await settled();
		expect(floating.work.asked).toBe(1);
		expect(ids()).toEqual(['code']);
		floating.work.dirty = false;
		dock.dockPanel('code');
		expect(ids()).toEqual([]);
		expect(floating.work.asked).toBe(1);
		floating.stop();
	});

	test('closing asks too; other panels, and one whose editor is gone, never do', async () => {
		let closed = 0;
		const { work, stop } = holding('code');
		expect(leavePanel('notes', () => { closed += 1; })).toBe(true);
		expect(leavePanel('code', () => { closed += 1; })).toBe(false);
		await settled();
		expect([closed, work.asked]).toEqual([1, 1]);
		const next = holding('code');
		stop();
		expect(leavePanel('code', () => { closed += 1; })).toBe(false);
		await settled();
		expect(next.work.asked).toBe(1);
		next.stop();
		expect(leavePanel('code', () => { closed += 1; })).toBe(true);
	});
});

describe('kept between visits', () => {
	const open = (server: string, account: string | null = '7') => dock.restoreFloatingPanels(server, account);

	test('each server gets its own windows back, in the same place and order', () => {
		let stop = open('https://a.example');
		floats.openFloating('users', rect);
		floats.openFloating('notes', { ...rect, x: 300 });
		floats.raiseFloating('users');
		stop();
		stop = open('https://b.example');
		expect(ids()).toEqual([]);
		stop();
		stop = open('https://a.example');
		expect(floats.floatingPanel('notes')?.rect).toEqual({ ...rect, x: 300 });
		expect(get(floats.frontPanelId)).toBe('users');
		stop();
	});

	// Ids name channels: the next person at this computer must not get them, nor learn them.
	test('each account has its own set, and somebody without one leaves nothing behind', () => {
		let stop = open('https://a.example', '7');
		floats.openFloating('channel:private-room', rect);
		stop();
		for (const other of ['8', null]) {
			stop = open('https://a.example', other);
			expect(ids()).toEqual([]);
			floats.openFloating('users', rect);
			stop();
		}
		expect(Object.keys(JSON.parse(storage.get(KEY)!)).sort()).toEqual(['https://a.example#7', 'https://a.example#8']);
		stop = open('https://a.example', '7');
		expect(ids()).toEqual(['channel:private-room']);
		stop();
	});

	test('a set from before accounts were told apart belongs to nobody and is removed', () => {
		storage.set(KEY, JSON.stringify({ 'https://a.example': [{ id: 'channel:private-room', rect }] }));
		const stop = open('https://a.example');
		expect(ids()).toEqual([]);
		floats.openFloating('users', rect);
		stop();
		expect(storage.get(KEY)).not.toContain('private-room');
	});

	test('a snapped panel comes back snapped and still remembers its own size', () => {
		let stop = open('https://a.example');
		floats.openFloating('users', rect);
		floats.snapFloating('users', 'left');
		stop();
		stop = open('https://a.example');
		expect(floats.floatingPanel('users')).toMatchObject({ snapped: 'left', rect: { x: 0, width: 700 } });
		floats.restoreFloating('users');
		expect(floats.floatingPanel('users')?.rect).toEqual(rect);
		stop();
	});

	test('a panel the layout already pins is not restored as a second copy', () => {
		storage.set(KEY, JSON.stringify({ 'https://a.example#7': [{ id: 'users', rect }, { id: 'notes', rect }] }));
		dock.pinPanel('users');
		const stop = open('https://a.example');
		expect(ids()).toEqual(['notes']);
		stop();
	});

	test('damaged or hostile saved data opens nothing and breaks nothing', () => {
		for (const saved of ['not json', '[]', '{"https://a.example#7":{"id":"users"}}', JSON.stringify({ 'https://a.example#7': [{ id: 'users', rect: { x: 'left', y: 0, width: 1, height: 1 } }, { id: 4, rect }, null, { id: 'notes', rect }, { id: 'notes', rect }] })]) {
			storage.set(KEY, saved);
			const stop = open('https://a.example');
			expect(ids().filter((id) => id !== 'notes')).toEqual([]);
			expect(ids().length).toBeLessThanOrEqual(1);
			stop();
		}
	});
});

describe('a smaller window', () => {
	test('brings panels back within reach, and re-fits a snapped one', () => {
		floats.openFloating('users', { x: 1000, y: 380, width: 400, height: 500 });
		floats.openFloating('notes', rect);
		floats.snapFloating('notes', 'right');
		(globalThis.window as { innerWidth: number }).innerWidth = 1000;
		floats.refitFloating();
		expect(floats.floatingPanel('users')?.rect.x).toBe(600);
		expect(floats.floatingPanel('notes')?.rect).toMatchObject({ x: 500, width: 500 });
	});

	test('phone widths show sheets instead, so every place is kept for later', () => {
		floats.openFloating('users', { ...rect, x: 900 });
		(globalThis.window as { innerWidth: number }).innerWidth = 600;
		floats.refitFloating();
		expect(floats.floatingPanel('users')?.rect.x).toBe(900);
	});
});

describe('sizing from an edge', () => {
	const area = { x: 0, y: 0, width: 1400, height: 900 };
	test('the opposite side never moves, not even at the smallest size', () => {
		const west = resizeRect(rect, 'w', 1000, 0, area);
		expect(west.width).toBe(MIN_PANEL_WIDTH);
		expect(west.x + west.width).toBe(rect.x + rect.width);
		const north = resizeRect(rect, 'nw', -40, -30, area);
		expect(north).toEqual({ x: 60, y: 70, width: 440, height: 530 });
	});
	test('it stops at the edge of the window', () => {
		expect(resizeRect(rect, 'se', 5000, 5000, area)).toEqual({ x: 100, y: 100, width: 1300, height: 800 });
		expect(fitRect({ x: -50, y: 880, width: 2000, height: 100 }, area)).toEqual({ x: 0, y: 700, width: 1400, height: 200 });
	});
});
