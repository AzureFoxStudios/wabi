/**
 * A picture somebody can look at closely. Two actions and a store, so any component can have it:
 *
 *   const zoom = createPictureZoom();
 *   <div use:zoom.frame><div use:zoom.picture={address}><img …></div></div>
 *   <ZoomButtons {zoom} />
 *
 * What lies on the picture and is placed in percent stays on its spot. To keep its size as well, it
 * takes `scale: calc(1 / var(--closer, 1))`. Another `picture` is shown whole again. While there is none
 * in the frame, such as under a cover, the frame leaves the wheel and the fingers alone.
 */
import { get, writable, type Readable } from 'svelte/store';
import { ZOOM_STEP, zoomGestures, zoomKey, type ZoomGestures } from './gestures';
import { keptInSight, stepped, type Room, type Spot, type Step, type View } from './view';

/** What a double press goes to. */
const CLOSE_UP = 2.5;
const WHOLE: View = { scale: 1, x: 0, y: 0 };
const GLIDE = 'var(--w-dur-1) var(--w-ease)';

// As a number it glides along with the picture, so what lies on it has the same size all the way.
try {
	if (typeof CSS !== 'undefined') CSS.registerProperty?.({ name: '--closer', syntax: '<number>', inherits: true, initialValue: '1' });
} catch { /* it is one already */ }

interface FrameOptions { onpress?: ZoomGestures['onpress'] }

export interface PictureZoom {
	/** 1 is the whole picture. */
	scale: Readable<number>;
	frame: (node: HTMLElement, options?: FrameOptions) => { update(options?: FrameOptions): void; destroy(): void };
	picture: (node: HTMLElement, which: unknown) => { update(which: unknown): void; destroy(): void };
	closer(): void;
	further(): void;
	whole(): void;
	/** Bring a spot of the picture to the middle, both in percent. A whole picture shows it already. */
	show(x: number, y: number): void;
	/** True when the key was one of these: + − 0, and Shift with an arrow to move about. */
	key(event: KeyboardEvent): boolean;
}

export function createPictureZoom(): PictureZoom {
	const scale = writable(1);
	let frame: HTMLElement | null = null;
	let picture: HTMLElement | null = null;
	/** The corner counts from the frame, like in `view.ts`. */
	let view: View = WHOLE;
	let room: Room | null = null;

	function measure(): void {
		if (!frame || !picture) { room = null; return; }
		const { transform, transition } = picture.style;
		picture.style.transition = 'none';
		picture.style.transform = 'none';
		const at = picture.getBoundingClientRect(), around = frame.getBoundingClientRect();
		picture.style.transform = transform;
		void picture.offsetWidth; // Back where it was before it may glide again.
		picture.style.transition = transition;
		room = at.width > 0 && at.height > 0
			? { width: around.width, height: around.height, rest: { x: at.left - around.left, y: at.top - around.top, width: at.width, height: at.height } }
			: null;
	}

	function draw(glide: boolean): void {
		if (!picture) return;
		const close = view.scale > 1 && room !== null;
		picture.style.transformOrigin = '0 0';
		picture.style.transition = glide ? `transform ${GLIDE}, --closer ${GLIDE}` : 'none';
		picture.style.transform = close ? `translate(${view.x - room!.rest.x}px, ${view.y - room!.rest.y}px) scale(${view.scale})` : 'none';
		picture.style.setProperty('--closer', String(close ? view.scale : 1));
		if (frame) frame.toggleAttribute('data-close-up', close);
		if (get(scale) !== view.scale) scale.set(view.scale);
	}

	/** Close enough to see single pixels, also of a picture that is much larger than the window. */
	function most(): number {
		const image = picture?.querySelector('img');
		return Math.max(8, image && room ? (4 * image.naturalWidth) / room.rest.width : 0);
	}

	function step(change: Step, glide = false): void {
		if (!room) measure();
		if (!room) return;
		const from = view.scale > 1 ? view : { scale: 1, x: room.rest.x, y: room.rest.y };
		view = keptInSight(stepped(from, change, { least: 1, most: most() }), room);
		// Nearly the whole picture is the whole one, on the way out. On the way in every small step counts.
		if (view.scale < 1.005 && change.factor <= 1) view = { scale: 1, x: room.rest.x, y: room.rest.y };
		draw(glide);
	}

	const middle = (): Spot => ({ x: (room?.width ?? 0) / 2, y: (room?.height ?? 0) / 2 });
	function by(factor: number, at?: Spot): void {
		measure();
		step({ factor, from: at ?? middle(), to: at ?? middle() }, true);
	}
	function whole(glide = true): void {
		view = WHOLE;
		draw(glide);
	}

	// A turned phone, a wider window, the photo that takes the place of its small copy.
	const resized = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
		const before = room;
		measure();
		if (!room || view.scale === 1) return;
		// What was in the middle stays there.
		if (before) {
			const share = (spot: number, corner: number, size: number) => (spot - corner) / (size * view.scale);
			const x = share(before.width / 2, view.x, before.rest.width), y = share(before.height / 2, view.y, before.rest.height);
			view = { ...view, x: room.width / 2 - x * room.rest.width * view.scale, y: room.height / 2 - y * room.rest.height * view.scale };
		}
		view = keptInSight(view, room);
		draw(false);
	});

	let asked: FrameOptions | undefined;
	let gestures: ReturnType<typeof zoomGestures> | null = null;
	/** There is something to look at closely only while both are there. */
	function listen(): void {
		if (gestures && frame && picture) return;
		gestures?.destroy();
		gestures = frame && picture ? zoomGestures(frame, {
			onstep: (change) => step(change),
			ondouble: (at) => { if (view.scale > 1) whole(); else by(CLOSE_UP, at); },
			drag: () => view.scale > 1,
			// Only when somebody wants presses: without that, a mouse has the double press too.
			get onpress() { return asked?.onpress; }
		}) : null;
	}

	return {
		scale: { subscribe: scale.subscribe },
		frame(node, options) {
			asked = options;
			frame = node;
			resized?.observe(node);
			listen();
			return {
				update(next) { asked = next; },
				destroy() { resized?.unobserve(node); frame = null; listen(); room = null; view = WHOLE; scale.set(1); }
			};
		},
		picture(node, which) {
			let shown = which;
			picture = node;
			resized?.observe(node);
			room = null;
			whole(false);
			listen();
			return {
				update(next) { if (next === shown) return; shown = next; room = null; whole(false); },
				destroy() {
					resized?.unobserve(node);
					if (picture !== node) return;
					picture = null;
					listen();
					room = null;
					view = WHOLE;
					frame?.removeAttribute('data-close-up');
					scale.set(1);
				}
			};
		},
		closer: () => by(ZOOM_STEP),
		further: () => by(1 / ZOOM_STEP),
		whole: () => whole(),
		show(x, y) {
			if (view.scale === 1) return;
			measure();
			if (!room) return;
			const from = { x: view.x + (x / 100) * room.rest.width * view.scale, y: view.y + (y / 100) * room.rest.height * view.scale };
			step({ factor: 1, from, to: middle() }, true);
		},
		key(event) {
			const meant = zoomKey(event);
			if (!meant || !picture) return false;
			if (meant === 'in') by(ZOOM_STEP);
			else if (meant === 'out') by(1 / ZOOM_STEP);
			else if (meant === 'whole') whole();
			else {
				if (view.scale === 1) return false;
				measure();
				if (!room) return false;
				const from = middle();
				step({ factor: 1, from, to: { x: from.x + (meant.x * room.width) / 6, y: from.y + (meant.y * room.height) / 6 } }, true);
			}
			return true;
		}
	};
}
