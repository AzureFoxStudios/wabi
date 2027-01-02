/**
 * layoutStoreStates.ts
 * Layout store state definitions
 */

import { derived, readable, writable, type Readable } from 'svelte/store';
import type { User, Channel } from './socket-types';
import { createDefaultLayoutState, FALLBACK_WORKSPACE_PANEL_ID, type LayoutStateV1, type WorkspacePanelId } from '$lib/docking/layoutSchema';
import { resolveServerUrl } from './serverUrl';
import { getWorkspacePanelManifest } from './workspacePanels';

type RightPanelTab = WorkspacePanelId;

export const NOTES_DM_ID = '__keep_notes__';

export type HomeLayoutMode = 'dm-pure' | 'dm-focused' | 'server-browser';

const DEFAULT_NAV_WIDTH = 280;
const DEFAULT_RIGHT_WIDTH = 320;
const MIN_RIGHT_WIDTH = 220;
const OBVIOUS_GRAB_RAILS_KEY = 'wabi:obvious-grab-rails';
const HOME_LAYOUT_KEY = 'wabi:home-layout';
const STUB_STRIP_KEY = 'wabi:stub-strip';
const STUB_SIDE_KEY = 'wabi:stub-side';

export type RightPanelMode = 'none' | 'peek' | 'pinned';
export type StubSide = 'left' | 'right';
export type RailDensity = 'full' | 'icons-only' | 'hidden';
export type RailSide = 'left' | 'right';

export const DEFAULT_STUB_STRIP: WorkspacePanelId[] = ['users', 'dms', 'notes'];

/** True while the viewport matches `query`; false outside a browser. */
function mediaFlag(query: string): Readable<boolean> {
	return readable(false, (set) => {
		if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
			return;
		}
		const mql = window.matchMedia(query);
		set(mql.matches);
		const listener = (e: MediaQueryListEvent) => set(e.matches);
		mql.addEventListener('change', listener);
		return () => mql.removeEventListener('change', listener);
	});
}

/**
 * True while the room the layout has is `min`–`max` px wide. That is the window, or a smaller share
 * of it while a browser tab is grown (uiSize.ts): width rules only ever see the whole window.
 */
function roomFlag(min: number, max: number): Readable<boolean> {
	return readable(false, (set) => {
		if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
		let mql: MediaQueryList;
		const listener = (e: MediaQueryListEvent) => set(e.matches);
		const look = () => {
			mql?.removeEventListener('change', listener);
			const zoom = Number(document.documentElement.style.getPropertyValue('zoom')) || 1;
			mql = window.matchMedia(`(min-width: ${min * zoom}px) and (max-width: ${max * zoom}px)`);
			set(mql.matches);
			mql.addEventListener('change', listener);
		};
		look();
		window.addEventListener('wabi:ui-size', look);
		return () => { mql.removeEventListener('change', listener); window.removeEventListener('wabi:ui-size', look); };
	});
}

/** The phone shell structure (one top bar, drawers, sheets, the You page): up to 768px (§8.12). */
export const isMobile = mediaFlag('(max-width: 768px)');

/**
 * 600–768px (portrait tablets, e.g. iPad mini): the phone shell keeps its structure, but the five
 * destinations sit in a 72px left nav rail instead of the bottom nav (§8.13). The same query is
 * in styles/surfaces/mobile.css, so the first paint already has the rail.
 */
export const isNavRail = mediaFlag('(min-width: 600px) and (max-width: 768px)');

/**
 * 769–1023px: the desktop shell with the sidebar on its 60px compact rail by default; the full
 * sidebar opens over the stage as a drawer (§8.13). The stored sidebar width is the desktop
 * preference and is never rewritten by the band (it syncs to the account).
 */
export const isCompactShell = roomFlag(768.02, 1023.98);

/** The compact band's sidebar is open over the stage as a drawer. */
export const compactSidebarOpen = writable(false);

export const layoutState = writable<LayoutStateV1>(createDefaultLayoutState());
export const activeWorkspace = writable('default');
export const navDock = writable<any>('left');
export const rightPanelMode = writable<RightPanelMode>('none');
/** N3: center stage can host admin dashboard or full notes (chat = default shell). */
export type CenterPanelView = 'chat' | 'admin' | 'notes';
export const centerPanelView = writable<CenterPanelView>('chat');
export const activeRightTab = writable<RightPanelTab>(FALLBACK_WORKSPACE_PANEL_ID);
/** Committed pin — survives peek-over (hovering another stub only changes activeRightTab). */
export const pinnedPanelId = writable<WorkspacePanelId | null>(null);
/**
 * Panels pinned side by side in the dock, in pin order. Display order is the rail's order (stubStrip), so
 * dragging on the rail also rearranges the dock. Empty while a single legacy pin is in use — read it
 * through pinnedIds() in layoutStoreRightPanel.ts.
 */
export const dockStack = writable<WorkspacePanelId[]>([]);
export const DEFAULT_DOCK_STACK_LIMIT = 3;
/** Deliberately generous: this is a preference, not a guard rail. A tall monitor may want eight. */
export const MAX_DOCK_STACK_LIMIT = 12;
const DOCK_LIMIT_KEY = 'wabi:dock-stack-limit';

export function clampDockStackLimit(value: unknown): number {
	const n = Math.round(Number(value));
	if (!Number.isFinite(n)) return DEFAULT_DOCK_STACK_LIMIT;
	return Math.min(MAX_DOCK_STACK_LIMIT, Math.max(1, n));
}

function readDockLimit(): number {
	try {
		const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(DOCK_LIMIT_KEY);
		return raw === null ? DEFAULT_DOCK_STACK_LIMIT : clampDockStackLimit(raw);
	} catch {
		return DEFAULT_DOCK_STACK_LIMIT;
	}
}

/** How many panels may be pinned side by side in the dock. Per device. */
export const dockStackLimit = writable<number>(readDockLimit());
dockStackLimit.subscribe((value) => {
	try {
		if (typeof localStorage !== 'undefined') localStorage.setItem(DOCK_LIMIT_KEY, String(clampDockStackLimit(value)));
	} catch {
		/* preference just won't persist */
	}
});
export const showMobileChannels = writable(false);

export const channelSidebarWidth = writable(DEFAULT_NAV_WIDTH);

/**
 * How the compact band (isCompactShell) draws the sidebar, or null when the stored width decides
 * (outside the band, or a sidebar the person closed): the 60px rail at rest, the full column while
 * it is open as a drawer.
 */
export const compactShellTier: Readable<'compact' | 'full' | null> = derived(
	[isCompactShell, compactSidebarOpen, channelSidebarWidth],
	([$band, $open, $width]) => ($band && $width > 0 ? ($open ? 'full' : 'compact') : null)
);
export const rightPanelWidth = writable(DEFAULT_RIGHT_WIDTH);
export const isResizingChannel = writable(false);
export const isResizingRight = writable(false);

export const selectedDmChannelId = writable<string | null>(null);
export const dmOtherUser = writable<User | null>(null);
export const centerDmChannelId = writable<string | null>(null);
export const centerDmOtherUser = writable<User | null>(null);
export const selectedGroupChannel = writable<Channel | null>(null);
export const centerGroupChannel = writable<Channel | null>(null);
export const pinnedDmChannelId = writable<string | null>(null);
export const pinnedDmOtherUser = writable<User | null>(null);
export const obviousGrabRails = writable(false);

function readHomeLayout(): HomeLayoutMode {
	if (typeof localStorage === 'undefined') return 'server-browser';
	try {
		const stored = localStorage.getItem(HOME_LAYOUT_KEY);
		if (stored === 'dm-pure' || stored === 'dm-focused' || stored === 'server-browser') return stored;
	} catch { /* best effort */ }
	return 'server-browser';
}

export const homeLayout = writable<HomeLayoutMode>(readHomeLayout());

if (typeof localStorage !== 'undefined') {
	homeLayout.subscribe(value => {
		try { localStorage.setItem(HOME_LAYOUT_KEY, value); } catch { /* best effort */ }
	});
}

/** A docked room is on the strip by its id, and the next server can have another room with that id: each has a strip of its own. */
const ownStubStripKey = `${STUB_STRIP_KEY}:${typeof window === 'undefined' ? '' : resolveServerUrl().url}`;

/** What a server without a strip starts with is the last one, without rooms. */
function keepStubStrip(ids: WorkspacePanelId[]): void {
	try {
		localStorage.setItem(ownStubStripKey, JSON.stringify(ids));
		localStorage.setItem(STUB_STRIP_KEY, JSON.stringify(ids.filter((id) => !id.startsWith('channel:'))));
	} catch { /* best effort */ }
}

function readStubStrip(): WorkspacePanelId[] {
	if (typeof localStorage === 'undefined') return [...DEFAULT_STUB_STRIP];
	try {
		const stored = localStorage.getItem(ownStubStripKey) ?? localStorage.getItem(STUB_STRIP_KEY);
		if (stored) {
			const parsed = JSON.parse(stored) as unknown;
			if (Array.isArray(parsed)) {
				const ids = parsed.filter((id): id is WorkspacePanelId => typeof id === 'string' && id.length > 0);
				if (ids.length > 0) return ids;
			}
		}
	} catch { /* best effort */ }
	return [...DEFAULT_STUB_STRIP];
}

function readStubSide(): StubSide {
	if (typeof localStorage === 'undefined') return 'right';
	try {
		const stored = localStorage.getItem(STUB_SIDE_KEY);
		if (stored === 'left' || stored === 'right') return stored;
	} catch { /* best effort */ }
	return 'right';
}

/** Pure derivation used by the one-time seed: ordered union of stacks[].tabs,
 *  filtered to panels that resolve in the registry; falls back to the default
 *  strip. Kept separate from the localStorage wrapper so it is unit-testable. */
export function deriveStubStripFromDock(
	stacks: Array<{ tabs: WorkspacePanelId[] }> | undefined
): WorkspacePanelId[] {
	const seen = new Set<WorkspacePanelId>();
	const derived: WorkspacePanelId[] = [];
	for (const stack of stacks ?? []) {
		for (const id of stack.tabs) {
			if (seen.has(id) || getWorkspacePanelManifest(id) === null) continue;
			seen.add(id);
			derived.push(id);
		}
	}
	return derived.length > 0 ? derived : [...DEFAULT_STUB_STRIP];
}

/** One-time seed from the legacy dock: no-op once wabi:stub-strip exists. */
export function seedStubStripIfAbsent(stacks: Array<{ tabs: WorkspacePanelId[] }> | undefined): void {
	if (typeof localStorage === 'undefined') return;
	try {
		if (localStorage.getItem(STUB_STRIP_KEY) !== null) return;
	} catch { return; }

	const seeded = deriveStubStripFromDock(stacks);
	stubStrip.set(seeded);
	keepStubStrip(seeded);
}

export const stubStrip = writable<WorkspacePanelId[]>(readStubStrip());
export const stubSide = writable<StubSide>(readStubSide());
export const railDensity = writable<RailDensity>('full');
/** The side somebody chose for the server rail; null while nobody did, and it stands beside the channel list (railLayout.ts). */
export const railSide = writable<RailSide | null>(null);
/** The side of the window the server rail is on. */
export const railEdge = derived([railSide, navDock], ([$side, $dock]): RailSide => $side ?? ($dock === 'right' ? 'right' : 'left'));
export const railLayoutLoaded = writable(false);
export const focusMode = writable(false);

if (typeof localStorage !== 'undefined') {
	stubStrip.subscribe(keepStubStrip);
	stubSide.subscribe(value => {
		try { localStorage.setItem(STUB_SIDE_KEY, value); } catch { /* best effort */ }
	});
}

export const DEFAULT_CONSTANTS = {
	NAV_WIDTH: DEFAULT_NAV_WIDTH,
	RIGHT_WIDTH: DEFAULT_RIGHT_WIDTH,
	MIN_RIGHT_WIDTH: MIN_RIGHT_WIDTH,
	GRAB_RAILS_KEY: OBVIOUS_GRAB_RAILS_KEY
};

export let isApplyingLayout = false;
export let layoutLoaded = false;
export let persistTimer: ReturnType<typeof setTimeout> | null = null;

export function setIsApplyingLayout(value: boolean): void {
	isApplyingLayout = value;
}

export function setLayoutLoaded(value: boolean): void {
	layoutLoaded = value;
}

export function setPersistTimer(timer: ReturnType<typeof setTimeout> | null): void {
	persistTimer = timer;
}
