/**
 * Interface size: everything in Wabi larger or smaller, not only the text (that is "Text size",
 * accessibility.ts). It works like zooming a page with Ctrl and +, and is remembered on this device.
 *
 * One size, asked for in the way each place offers:
 *   desktop app        the window's own zoom (src-tauri/src/desktop.rs)
 *   phone or tablet    the page is laid out for a narrower screen (the viewport tag)
 *   browser tab        CSS zoom, with positions put right by uiSizeCoords.ts
 *
 * PROTOTYPE. Not done yet: applying it before the first paint, windows other than the main one,
 * and following Ctrl and + in the desktop app.
 */
import { browser } from '$app/environment';
import { get, writable } from 'svelte/store';
import { applyInterfaceScale, onTextSizeChange } from '$lib/accessibility';
import { isTauriRuntime } from '$lib/tauri-platform';
import { clampUiSize, planUiSize, type UiSizePlan } from '$lib/uiSizePlan';
import { installZoomCoordinates, type ZoomCoordinates } from '$lib/uiSizeCoords';

const KEY = 'wabi.uiSize';
type Way = 'desktop-app' | 'viewport' | 'css';

export const uiSize = writable(1);
export const uiSizePlan = writable<UiSizePlan>({ zoom: 1, text: 1, heldBack: false });

let textSize = 1;
let started = false;
let shownZoom = 1;
let coordinates: ZoomCoordinates | null = null;

export function getStoredUiSize(): number {
	if (!browser) return 1;
	try { return clampUiSize(localStorage.getItem(KEY) ?? 1); } catch { return 1; }
}

export function setUiSize(size: number): number {
	const next = clampUiSize(size);
	try { localStorage.setItem(KEY, String(next)); } catch { /* it lasts until the page closes */ }
	uiSize.set(next);
	apply();
	return next;
}

function way(): Way {
	if (isTauriRuntime()) return /android|iphone|ipad/i.test(navigator.userAgent) ? 'viewport' : 'desktop-app';
	// Only phones and tablets listen to the viewport tag. An iPad says it is a Mac, but Macs have no touch.
	const touchDevice = /android|iphone|ipad|mobile/i.test(navigator.userAgent) || (/macintosh/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
	return touchDevice ? 'viewport' : 'css';
}

/** The window in ordinary pixels, whatever size is on now. */
function realWidth(how: Way): number {
	if (how === 'viewport') return Math.min(screen.width, screen.height);
	if (how === 'desktop-app') return window.innerWidth * shownZoom;
	return window.innerWidth * (coordinates ? shownZoom : 1); // divided while CSS zoom is on
}

function apply(): void {
	if (!browser || !started) return;
	const how = way();
	const plan = planUiSize({ size: get(uiSize), text: textSize, width: realWidth(how), way: how === 'css' ? 'css' : 'page' });
	uiSizePlan.set(plan);
	applyInterfaceScale(plan.text);
	if (plan.zoom === shownZoom) return;
	if (how === 'desktop-app') void growDesktopApp(plan.zoom);
	else if (how === 'viewport') growPhone(plan.zoom);
	else growTab(plan.zoom);
}

async function growDesktopApp(zoom: number): Promise<void> {
	const { desktopAction } = await import('$lib/desktopShell');
	shownZoom = zoom;
	await desktopAction(`zoom-to-${Math.round(zoom * 100)}`);
}

function growPhone(zoom: number): void {
	const tag = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
	if (!tag) return;
	const width = Math.floor(Math.min(screen.width, screen.height) / zoom);
	tag.content = zoom === 1
		? 'width=device-width, initial-scale=1, viewport-fit=cover'
		: `width=${width}, initial-scale=${zoom}, viewport-fit=cover`;
	shownZoom = zoom;
}

function growTab(zoom: number): void {
	const root = document.documentElement;
	if (!CSS.supports('zoom', '1.25')) { // an old Firefox: the text alone grows, as before
		applyInterfaceScale(Math.min(1.5, textSize * get(uiSize)));
		return;
	}
	coordinates?.remove();
	coordinates = null;
	// At once: with less motion chosen, motion.css gives every change a moment of its own, and what is
	// measured below would still be the old size.
	root.style.setProperty('transition', 'none', 'important');
	root.style.setProperty('zoom', zoom === 1 ? '' : String(zoom));
	root.style.setProperty('--ui-window', '1');
	shownZoom = zoom;
	const seen = zoom === 1 ? null : measure();
	root.style.removeProperty('transition');
	if (!seen) { tellLayout(); return; }
	// "100% of the window" is grown by zoom as well, so it is divided back (styles/ui-size.css).
	root.style.setProperty('--ui-window', String(seen.window));
	coordinates = installZoomCoordinates(() => shownZoom, window, seen.rectsAreScaled);
	tellLayout();
}

function tellLayout(): void {
	window.dispatchEvent(new CustomEvent('wabi:ui-size')); // layoutStoreStates.ts: which sidebar fits
	window.dispatchEvent(new Event('resize'));
}

/** What this browser does, asked instead of assumed: browsers changed both of these over the years. */
function measure(): { window: number; rectsAreScaled: boolean } {
	const probe = document.createElement('div');
	probe.style.cssText = 'position:fixed;left:0;top:0;width:100px;height:100vh;visibility:hidden;pointer-events:none';
	document.documentElement.append(probe);
	const box = probe.getBoundingClientRect();
	const rectsAreScaled = Math.abs(box.width - 100) > 1;
	const drawn = rectsAreScaled ? box.height : box.height * shownZoom;
	probe.remove();
	return { rectsAreScaled, window: window.innerHeight > 0 && drawn > 0 ? Math.round((drawn / window.innerHeight) * 1000) / 1000 : shownZoom };
}

/** Called once by the page that owns the app. */
export function startUiSize(): () => void {
	if (!browser || started) return () => {};
	started = true;
	uiSize.set(getStoredUiSize());
	const stopText = onTextSizeChange((size) => { textSize = size; apply(); });
	let frame = 0;
	const onResize = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(apply); };
	window.addEventListener('resize', onResize);
	return () => { started = false; stopText(); cancelAnimationFrame(frame); window.removeEventListener('resize', onResize); };
}
