/**
 * The Scratchpad out of its tray: a panel like any other, so it floats over the page, pins beside
 * it or takes a window of its own. A panel has one copy (layoutStoreRightPanel), and the tray's
 * editor counts: while the pad is out, the tray only says so and offers it back.
 */
import { derived, get } from 'svelte/store';
import { closeRightPanel, floatPanel, openRightPanel, removeStub, unpinOne } from './layoutStoreRightPanel';
import { activeRightTab, dockStack, isMobile, pinnedPanelId, rightPanelMode, stubStrip } from './layoutStoreStates';
import { closeFloating, floatingIds, floatingPanel, focusFloating, getWorkArea, isFloating } from './windowing/floatingPanelStore';
import { closePanelWindow, focusPanelWindow, windowedIds } from './windowing/panelWindows';
import type { Rect } from './windowing/types';

export const SCRATCHPAD_PANEL = 'scratchpad';
const WIDTH = 380;
const HEIGHT = 340;

/** The pad is showing as a panel: floating, in its own window, pinned or peeked. */
export const scratchpadOut = derived(
	[floatingIds, windowedIds, rightPanelMode, activeRightTab, pinnedPanelId, dockStack],
	([$floating, $windowed, $mode, $active, $pinned, $stack]) =>
		$floating.split('\n').includes(SCRATCHPAD_PANEL) ||
		$windowed.includes(SCRATCHPAD_PANEL) ||
		($mode !== 'none' && ($active === SCRATCHPAD_PANEL || $pinned === SCRATCHPAD_PANEL || $stack.includes(SCRATCHPAD_PANEL)))
);

let lastPlace: Rect | undefined;
let broughtStub = false;
let caretWanted = false;

/** The editor asks this once as it appears: whoever summoned the pad wants to type in it. */
export function takeCaret(): boolean {
	const wanted = caretWanted;
	caretWanted = false;
	return wanted;
}

/** The lower corner, above the footer band: the composer and the tray stay in reach. */
const FOOT = 80;
function corner(): Rect {
	const area = getWorkArea();
	return { x: area.x + area.width - WIDTH - 24, y: area.y + area.height - HEIGHT - FOOT - 16, width: WIDTH, height: HEIGHT };
}

/** Just off the tray, and wholly on the page however narrow the dock is. */
function besideTray(from: Pick<Rect, 'x' | 'y'>): Rect {
	const lowest = corner();
	return { ...lowest, x: Math.max(getWorkArea().x, Math.min(from.x, lowest.x)), y: Math.min(from.y, lowest.y) };
}

/** Lift the pad out over the page. `from`: the tray it leaves, otherwise where it last floated. */
export function floatScratchpad(from?: Pick<Rect, 'x' | 'y'>): void {
	if (!get(stubStrip).includes(SCRATCHPAD_PANEL)) broughtStub = true;
	caretWanted = true;
	if (get(isMobile)) openRightPanel(SCRATCHPAD_PANEL);
	else floatPanel(SCRATCHPAD_PANEL, from ? besideTray(from) : lastPlace ?? corner());
}

/** Put the pad away; the tray has it again. A rail stub that only came along with it leaves too. */
export function stowScratchpad(): void {
	lastPlace = floatingPanel(SCRATCHPAD_PANEL)?.rect ?? lastPlace;
	closeFloating(SCRATCHPAD_PANEL);
	closePanelWindow(SCRATCHPAD_PANEL);
	if (get(activeRightTab) === SCRATCHPAD_PANEL && get(rightPanelMode) !== 'none') closeRightPanel();
	unpinOne(SCRATCHPAD_PANEL);
	if (broughtStub) removeStub(SCRATCHPAD_PANEL);
	broughtStub = false;
}

/** /scratch: show the pad, or bring it forward. */
export function openScratchpad(): void {
	if (!get(isMobile) && isFloating(SCRATCHPAD_PANEL)) focusFloating(SCRATCHPAD_PANEL);
	else if (!focusPanelWindow(SCRATCHPAD_PANEL)) floatScratchpad();
}

/** Ctrl/Cmd+Shift+N: the pad comes and goes. In a window of its own it comes forward instead. */
export function toggleScratchpad(): void {
	const shown = get(isMobile) ? get(scratchpadOut) : isFloating(SCRATCHPAD_PANEL);
	if (shown) stowScratchpad();
	else openScratchpad();
}
