/**
 * The old monitor (Settings, Appearance, Effects): what one slider does to the screen.
 *
 * The page itself is bent by an SVG filter that reads, for every point, how far to look aside from one small
 * picture (`bendMap`). That is far cheaper than noise and blurs worked out again for every frame. Lines,
 * shade and the dark rim lie on top, outside the filter. Firefox gets the same tube without the bend (BENDS_HERE).
 *
 * A filter moves what is seen, not where a click lands. So the bend is nothing in the middle and stays under
 * half of the smallest button in the corners (MAX_BEND).
 */
import { get, writable } from 'svelte/store';

export interface Tube {
	/** How far the corners are pulled in, in px, at each side. */
	bend: number;
	/** How much further green and blue are bent than red: colors part toward the corners only. Costs a second bend. */
	fringe: number;
	/** How hard a band of the picture slips sideways while it travels down, 0 to 1. */
	slip: number;
	lines: number;
	mask: number;
	shade: number;
	roll: number;
	flicker: number;
	/** Roundness of the corners of the glass, in px. */
	corner: number;
}

export const MAX_BEND = 10.5;
export const TUBE_OFF = 0.002;

/**
 * Firefox works out feDisplacementMap and feImage on the processor, for the whole window and every frame: 10 frames
 * a second on a computer with a fast graphics card (Firefox 162; gfx.webrender.svg-filter-effects.fedisplacementmap
 * and .feimage are off). What it does do on the graphics card is moving colors and strips aside, so there the
 * picture stays flat behind the glass and the rest is made of that.
 */
export const bendsIn = (userAgent: string) => !/\bFirefox\//.test(userAgent);
export const BENDS_HERE = bendsIn(typeof navigator === 'undefined' ? '' : (navigator.userAgent ?? ''));
/** The rim of a flat picture: enough to look like glass, too little to cover anything. */
export const FLAT_RIM = 0.4;

const part = (value: number, from: number, to: number) => Math.min(1, Math.max(0, (value - from) / (to - from)));

export function clampStrength(value: unknown): number {
	const number = typeof value === 'number' ? value : Number(value);
	return Number.isFinite(number) ? Math.min(1, Math.max(0, number)) : 0;
}

/** The names on the slider: light phosphor, arcade monitor, warped glass, bad sync, dying tube. */
export function tubeAt(strength: number): Tube {
	const s = clampStrength(strength);
	return {
		bend: MAX_BEND * Math.pow(s, 0.6),
		fringe: 0.24 * part(s, 0.42, 1),
		slip: part(s, 0.6, 1),
		lines: 0.1 + 0.24 * s,
		mask: 0.03 + 0.07 * s,
		shade: 0.42 * s,
		roll: 0.02 + 0.07 * s,
		flicker: 0.5 * part(s, 0.1, 1),
		corner: 10 + 34 * Math.pow(s, 0.6)
	};
}

/** The shape of the glass: nothing along the middle of the screen, all of it in the corners. -1 to 1 in and out. */
export function glass(u: number, v: number): [number, number] {
	return [u * v * v, v * u * u];
}

/** Red says how far to look sideways, green how far up or down; the middle value is "stay". */
export function bendPixels(size: number): Uint8ClampedArray<ArrayBuffer> {
	const pixels = new Uint8ClampedArray(size * size * 4);
	for (let j = 0; j < size; j++) {
		for (let i = 0; i < size; i++) {
			const [x, y] = glass(((i + 0.5) / size) * 2 - 1, ((j + 0.5) / size) * 2 - 1);
			pixels.set([127.5 + 127.5 * x, 127.5 + 127.5 * y, 128, 255], (j * size + i) * 4);
		}
	}
	return pixels;
}

/** A soft band laid over the map: where it is, red goes up, and that strip of the picture slips aside. */
export function slipPixels(height: number, slip: number): Uint8ClampedArray<ArrayBuffer> {
	const pixels = new Uint8ClampedArray(height * 4);
	for (let j = 0; j < height; j++) {
		const at = (j + 0.5) / height;
		pixels.set([255, 128, 128, 255 * slip * Math.sin(Math.PI * at) ** 2], j * 4);
	}
	return pixels;
}

function toUrl(pixels: Uint8ClampedArray<ArrayBuffer>, width: number): string {
	const canvas = document.createElement('canvas');
	canvas.width = width;
	canvas.height = pixels.length / 4 / width;
	canvas.getContext('2d')?.putImageData(new ImageData(pixels, width), 0, 0);
	return canvas.toDataURL();
}

let bendUrl = '';
export const bendMap = () => (bendUrl ||= toUrl(bendPixels(128), 128));

let held: HTMLImageElement | undefined;
/**
 * Resolves when the picture is loaded. WebKitGTK, which the Linux desktop app runs in, draws a filter without a
 * picture that is not there yet, and does not draw it again: the rim would curve around a page that stays flat.
 */
export async function bendMapLoaded(): Promise<void> {
	if (!held) {
		held = new Image();
		held.src = bendMap();
	}
	await held.decode().catch(() => undefined);
}
export const slipMap = (slip: number) => toUrl(slipPixels(64, slip), 1);

/** The dark rim around the glass: the whole screen with the bent, round-cornered picture cut out of it. */
export function rimPath(width: number, height: number, bend: number, corner: number): string {
	if (!(width > 0 && height > 0)) return '';
	const inset = 1.5; // Over the outermost pixels, which a bent edge leaves jagged.
	const r = Math.min(corner, width / 4, height / 4);
	const points: [number, number][] = [];
	const line = (x1: number, y1: number, x2: number, y2: number) => {
		for (let i = 0; i < 16; i++) points.push([x1 + ((x2 - x1) * i) / 16, y1 + ((y2 - y1) * i) / 16]);
	};
	const turn = (x: number, y: number, from: number) => {
		for (let i = 0; i < 8; i++) {
			const angle = ((from + (i / 8) * 90) * Math.PI) / 180;
			points.push([x + r * Math.cos(angle), y + r * Math.sin(angle)]);
		}
	};
	line(r, 0, width - r, 0);
	turn(width - r, r, -90);
	line(width, r, width, height - r);
	turn(width - r, height - r, 0);
	line(width - r, height, r, height);
	turn(r, height - r, 90);
	line(0, height - r, 0, r);
	turn(r, r, 180);
	const bent = points.map(([x, y]) => {
		const u = (x / width) * 2 - 1;
		const v = (y / height) * 2 - 1;
		const [dx, dy] = glass(u, v);
		return `${(x - bend * dx - inset * u).toFixed(1)} ${(y - bend * dy - inset * v).toFixed(1)}`;
	});
	return `M-9 -9H${width + 9}V${height + 9}H-9ZM${bent.join('L')}Z`;
}

/** 3 is everything; 2 has no slipping band, 1 no parted colors either, 0 leaves the picture flat, without any filter, and nothing on it moves. */
export type TubeLevel = 0 | 1 | 2 | 3;

/** What this computer keeps up with. Settings says so when it is 0. */
export const tubeLevel = writable<TubeLevel>(3);

/** Under about 18 frames a second the app is no longer pleasant to use, and the slider hard to put back. */
const SLOW_FRAME_MS = 55;

/** The usual frame, so that one long one does not count. */
export function usualFrame(frames: number[]): number {
	return [...frames].sort((a, b) => a - b)[Math.floor(frames.length / 2)] ?? 0;
}

/** What to do without next: the band costs the most and is missed the least, the bend is what makes it a tube. */
export function lessTube(level: TubeLevel, slips: boolean, parts: boolean): TubeLevel {
	if (level > 2 && slips) return 2;
	return level > 1 && parts ? 1 : 0;
}

/** The usual frame of one second. The first frames after a change are the change itself. */
function oneSecond(signal: AbortSignal, skip = 0): Promise<number> {
	return new Promise((resolve) => {
		const frames: number[] = [];
		let since = 0;
		let last = 0;
		let skipped = 0;
		requestAnimationFrame(function step(now) {
			if (signal.aborted) return resolve(0);
			if (skipped++ >= skip) {
				if (last) frames.push(now - last);
				else since = now;
				last = now;
			}
			if (frames.length >= 4 && now - since >= 1000) return resolve(usualFrame(frames));
			requestAnimationFrame(step);
		});
	});
}

/**
 * Somebody whose computer cannot keep up gets less of it, one part at a time, not an app that crawls. If the flat
 * picture is no faster, something else was busy, such as the app starting, and they get everything back.
 */
export async function keepUp(now: () => { slips: boolean; parts: boolean }, signal: AbortSignal): Promise<void> {
	const before = get(tubeLevel);
	let frame = 0;
	// The first second still has frames from before the change in it, and a good one would end the watch.
	await oneSecond(signal, 3);
	for (let i = 0; i < 2; i++) {
		frame = await oneSecond(signal);
		if (signal.aborted || frame <= SLOW_FRAME_MS) return;
	}
	for (let level = before; level > 0; ) {
		const { slips, parts } = now();
		tubeLevel.set((level = lessTube(level, slips, parts)));
		const after = await oneSecond(signal, 3);
		if (signal.aborted || after <= SLOW_FRAME_MS) return;
		if (level === 0 && after > frame * 0.75) tubeLevel.set(before);
	}
}
