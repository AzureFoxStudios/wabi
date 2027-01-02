/**
 * Companion panels lifted out of the dock: where each one is, how big, and which is in front.
 * What a panel shows comes from the workspace panel registry; which of dock, float and rail a panel
 * is in is decided by layoutStoreRightPanel (floatPanel, dockPanel). Positions belong to this
 * screen, so they are kept on this device and never travel with the account's layout.
 */
import { pageTop } from '$lib/pageTop';
import { browser } from '$app/environment';
import { derived, get, writable, type Readable } from 'svelte/store';
import { clampRectToViewport, createDefaultRect, fitRect, getSnapRect } from './snapMath';
import type { DropTarget, FloatingPanel, Rect, SnapZone } from './types';

const STORAGE_KEY = 'wabi.floatingPanels.v1';
/** layoutStoreStates' isMobile: these widths show panels as sheets. */
const PHONE_WIDTH = 768;
/** More than this many windows over one page is a stuck state, not a layout. */
const MAX_SAVED = 12;

const panels = writable<FloatingPanel[]>([]);
export const floatingPanels: Readable<FloatingPanel[]> = { subscribe: panels.subscribe };
export const floatingIds = derived(panels, ($panels) => $panels.map((panel) => panel.id).join('\n'));
export const frontPanelId = derived(panels, ($panels) =>
	$panels.reduce<FloatingPanel | null>((front, panel) => (!front || panel.z > front.z ? panel : front), null)?.id ?? null
);
/** The outline shown while a dragged panel is over somewhere it can land. */
export const dropTarget = writable<DropTarget | null>(null);
/** Bumped when the person asked for a floating panel by name: its window takes the focus. */
export const focusRequest = writable<{ id: string; turn: number } | null>(null);

/** The window below the desktop titlebar. */
export function getViewportRect(): Rect {
	if (!browser) return { x: 0, y: 0, width: 1280, height: 800 };
	const top = Math.min(window.innerHeight, pageTop());
	return { x: 0, y: top, width: window.innerWidth, height: window.innerHeight - top };
}

let servers = { left: 0, right: 0 };
/** The width of the server rail at either edge of the window, 0 where it isn't. What fills a part of the window fits itself again. */
export function keepClearOfServers(left: number, right: number): void {
	servers = { left, right };
	refitFloating();
}

/** Where a panel goes by itself: between the stub rail and the server rail, so every server can still be clicked. */
export function getWorkArea(): Rect {
	const reach = getReach();
	const from = Math.max(reach.x, servers.left);
	return { ...reach, x: from, width: Math.min(reach.x + reach.width, getViewportRect().width - servers.right) - from };
}

/** Where a hand may put one: also over the server rail, but not over the stub rail, which is how a panel gets back. */
export function getReach(): Rect {
	const viewport = getViewportRect();
	const rail = browser ? document.querySelector?.('.rail')?.getBoundingClientRect() : undefined;
	if (!rail?.width) return viewport;
	const onLeft = rail.left < viewport.width / 2;
	// The server rail may stand between the stubs and the edge of the window.
	const from = onLeft ? rail.left + rail.width : viewport.x;
	return { ...viewport, x: from, width: (onLeft ? viewport.x + viewport.width : rail.left) - from };
}

const topZ = (list: readonly FloatingPanel[]) => list.reduce((max, panel) => Math.max(max, panel.z), 0);
const change = (id: string, next: (panel: FloatingPanel, list: FloatingPanel[]) => FloatingPanel) =>
	panels.update((list) => (list.some((panel) => panel.id === id) ? list.map((panel) => (panel.id === id ? next(panel, list) : panel)) : list));

export function isFloating(id: string): boolean {
	return get(panels).some((panel) => panel.id === id);
}

export function floatingPanel(id: string): FloatingPanel | undefined {
	return get(panels).find((panel) => panel.id === id);
}

/** Open a window for the panel, or bring its window forward when it has one. */
export function openFloating(id: string, rect?: Rect): void {
	if (raiseFloating(id)) {
		if (rect) moveFloating(id, rect);
		return;
	}
	panels.update((list) => [
		...list,
		{ id, z: topZ(list) + 1, rect: rect ? clampRectToViewport(rect, getViewportRect()) : createDefaultRect(getWorkArea(), list.length) }
	]);
}

export function closeFloating(id: string): void {
	panels.update((list) => (list.some((panel) => panel.id === id) ? list.filter((panel) => panel.id !== id) : list));
}

/** Bring a panel's window in front. False when it has none. */
export function raiseFloating(id: string): boolean {
	if (!isFloating(id)) return false;
	// The list keeps its order: moving a mounted panel in the page would reload what it embeds.
	if (get(frontPanelId) !== id) change(id, (panel, list) => ({ ...panel, z: topZ(list) + 1 }));
	return true;
}

let turn = 0;
export function focusFloating(id: string): boolean {
	if (!raiseFloating(id)) return false;
	focusRequest.set({ id, turn: ++turn });
	return true;
}

export function moveFloating(id: string, rect: Rect): void {
	change(id, (panel) => ({ id: panel.id, z: panel.z, rect: clampRectToViewport(rect, getViewportRect()) }));
}

export function snapFloating(id: string, zone: SnapZone): void {
	change(id, (panel) => ({ ...panel, restore: panel.snapped ? panel.restore : panel.rect, rect: getSnapRect(zone, getWorkArea()), snapped: zone }));
}

export function restoreFloating(id: string): void {
	change(id, (panel) => ({ id: panel.id, z: panel.z, rect: fitRect(panel.restore ?? panel.rect, getWorkArea()) }));
}

/**
 * The window changed size: nothing may be left where it cannot be reached. Below the phone
 * breakpoint nothing floats, so the places are kept for when the window is wide again.
 */
export function refitFloating(): void {
	const area = getWorkArea();
	const reach = getReach();
	if (getViewportRect().width <= PHONE_WIDTH || area.height < 1) return;
	panels.update((list) =>
		list.map((panel) => ({ ...panel, rect: panel.snapped ? getSnapRect(panel.snapped, area) : fitRect(panel.rect, reach) }))
	);
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isRect = (value: unknown): value is Rect => {
	const rect = value as Rect | null;
	return !!rect && finite(rect.x) && finite(rect.y) && finite(rect.width) && finite(rect.height);
};
const ZONES = new Set<string>(['left', 'right', 'top', 'bottom', 'top-left', 'top-right', 'bottom-left', 'bottom-right', 'maximize']);

function readSaved(): Record<string, unknown> {
	try {
		const saved: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
		return saved && typeof saved === 'object' && !Array.isArray(saved) ? (saved as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

function parseSaved(value: unknown): FloatingPanel[] {
	if (!Array.isArray(value)) return [];
	const seen = new Set<string>();
	return value
		.filter((item): item is FloatingPanel => {
			const ok = !!item && typeof item.id === 'string' && isRect(item.rect) && !seen.has(item.id);
			if (ok) seen.add(item.id);
			return ok;
		})
		.slice(-MAX_SAVED)
		.map((item, index) => ({
			id: item.id,
			rect: item.rect,
			z: index + 1,
			...(typeof item.snapped === 'string' && ZONES.has(item.snapped) ? { snapped: item.snapped, restore: isRect(item.restore) ? item.restore : item.rect } : {})
		}));
}

/** Every set by "server#account". What was saved before accounts were told apart is nobody's. */
function savedSets(): Record<string, unknown> {
	return Object.fromEntries(Object.entries(readSaved()).filter(([scope]) => scope.includes('#')));
}

/**
 * Bring back this account's floating panels and keep them saved. Panel ids can name channels, so
 * each account on each server has its own set, and without an account none is kept. Saving waits
 * for a pause: a drag changes the position every frame.
 */
export function startFloatingPanels(server: string, account: string | null): () => void {
	if (!browser) return () => {};
	const scope = account ? `${server}#${account}` : null;
	panels.set(scope ? parseSaved(readSaved()[scope]) : []);
	refitFloating();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const save = () => {
		clearTimeout(timer);
		timer = undefined;
		if (!scope) return;
		const all = savedSets();
		const list = [...get(panels)].sort((a, b) => a.z - b.z).map(({ id, rect, snapped, restore }) => ({ id, rect, snapped, restore }));
		if (list.length) all[scope] = list;
		else delete all[scope];
		try { localStorage.setItem(STORAGE_KEY, JSON.stringify(all)); } catch { /* the windows still work for this session */ }
	};
	let first = true;
	const stop = panels.subscribe(() => {
		if (first) { first = false; return; }
		clearTimeout(timer);
		timer = setTimeout(save, 250);
	});
	window.addEventListener('resize', refitFloating);
	window.addEventListener('pagehide', save);
	return () => {
		stop();
		if (timer) save();
		window.removeEventListener('resize', refitFloating);
		window.removeEventListener('pagehide', save);
		panels.set([]);
	};
}
