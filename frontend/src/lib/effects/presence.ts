/**
 * When moving backgrounds move: as long as they are on screen. Somebody who sits back and only looks is who
 * they are for, so there is no timer that stops them. They stop where nobody can see them, in a hidden page,
 * a minimized window or under Discord's page. On a machine without a graphics card the processor draws every frame; there they
 * go on with fewer frames once nobody has touched the page for a moment.
 */
const IDLE_AFTER_MS = 4000;
/** The gap between frames of an untouched page when the processor draws them. */
export const SOFTWARE_IDLE_FRAME_MS = 200;

let accelerated: boolean | undefined;

/** Whether a graphics card draws this page. Asked once, with a throwaway context. */
export function hasGraphicsCard(): boolean {
	if (accelerated !== undefined) return accelerated;
	accelerated = false;
	try {
		const gl = document.createElement('canvas').getContext('webgl', { failIfMajorPerformanceCaveat: true });
		if (gl) {
			const info = gl.getExtension('WEBGL_debug_renderer_info');
			const name = info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : '';
			accelerated = !/swiftshader|llvmpipe|softpipe|software|basic render/i.test(name);
			gl.getExtension('WEBGL_lose_context')?.loseContext();
		}
	} catch {
		// No WebGL at all: the processor draws.
	}
	return accelerated;
}

/** The gap to keep between frames now, for something that would like `wanted` milliseconds. */
export function frameGap(wanted: number, idle: boolean, card = hasGraphicsCard()): number {
	return idle && !card ? Math.max(wanted, SOFTWARE_IDLE_FRAME_MS) : wanted;
}

let covered = false;
const coverAsked = new Set<() => void>();

/** Discord stands over the stage: Wabi keeps still underneath, and the processor is Discord's. */
export function coverPage(on: boolean): void {
	if (covered === on) return;
	covered = on;
	document.documentElement.toggleAttribute('data-covered', on);
	for (const tell of coverAsked) tell();
}

const SIGNS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'] as const;

export interface Presence {
	/** Nobody has touched the page for a moment. They may well be looking at it. */
	readonly idle: boolean;
	stop(): void;
}

/** Tells `change` whether the page is on screen: at once, and whenever that changes. */
export function watchPresence(change: (visible: boolean) => void): Presence {
	let idle = false, minimized = false, stopped = false, told: boolean | undefined;
	let timer = 0;
	let unlisten: (() => void) | undefined;
	const tell = () => {
		const visible = !minimized && !covered && !document.hidden;
		if (visible !== told) change((told = visible));
	};
	const sign = () => {
		idle = false;
		window.clearTimeout(timer);
		timer = window.setTimeout(() => (idle = true), IDLE_AFTER_MS);
	};
	for (const name of SIGNS) window.addEventListener(name, sign, { passive: true });
	document.addEventListener('visibilitychange', tell);
	coverAsked.add(tell);
	// WebKitGTK does not report a minimized window as hidden; the desktop shell does.
	void import('$lib/tauri-window')
		.then(({ listenForWindowStateChanges }) => listenForWindowStateChanges((state) => { minimized = state === 'minimized'; tell(); }))
		.then((stop) => { if (stopped) stop(); else unlisten = stop; })
		.catch(() => {});
	sign();
	tell();
	return {
		get idle() { return idle; },
		stop() {
			stopped = true;
			window.clearTimeout(timer);
			for (const name of SIGNS) window.removeEventListener(name, sign);
			document.removeEventListener('visibilitychange', tell);
			coverAsked.delete(tell);
			unlisten?.();
		}
	};
}
