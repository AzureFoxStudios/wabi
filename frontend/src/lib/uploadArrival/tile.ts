/** One picture on one canvas: gets it ready in small pieces, then draws it whenever it moves on. */
import type { PictureKind } from './kinds';
import { aimOf, Glide, landing, landingMs, type Sent } from './pace';
import { prepare, type Painter, type Pixels } from './paint';

/** More pixels than this are not worth their time at this size. */
const MOST_PIXELS = 90_000;
/** When drawing takes longer than this, every second frame is enough. */
const SLOW_MS = 7;

/** Nothing is left waiting longer than this on a busy page. */
const LONGEST_BREATH_MS = 150;
/** Lets everything else go first: the upload itself, typing, the message. Goes on when the page is idle. */
export const breath = (): Promise<void> => new Promise((resolve) => {
	if (typeof requestIdleCallback === 'function') requestIdleCallback(() => resolve(), { timeout: LONGEST_BREATH_MS });
	else setTimeout(resolve, 0);
});

/** Size of the canvas for a tile, sharp on a dense screen but within the limit. */
export function canvasSize(width: number, height: number, density: number): { width: number; height: number } {
	const scale = Math.min(Math.min(2, Math.max(1, density)), Math.sqrt(MOST_PIXELS / Math.max(1, width * height)));
	return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

export class Tile {
	private paint: Painter | null = null;
	private image: ImageData | null = null;
	private readonly glide = new Glide();
	private frame = 0;
	private last = 0;
	private skip = false;
	private slow = false;
	private closed = false;
	private stopped = false;
	private land: { from: number; at: number; done: () => void } | null = null;
	private toLand: { delay: number; done: () => void } | null = null;

	constructor(
		private readonly canvas: HTMLCanvasElement,
		/** Reduced motion: no moving picture, only the still one, gray until its file is up. */
		private readonly still = false
	) {}

	/** False when the tile was closed meanwhile or the canvas cannot be used. */
	async show(picture: Pixels, kind: PictureKind): Promise<boolean> {
		const steps = prepare(this.still ? 'flood' : kind, picture);
		for (;;) {
			const step = steps.next();
			if (step.done) { this.paint = step.value; break; }
			await breath();
			if (this.closed) return false;
		}
		this.canvas.width = picture.width;
		this.canvas.height = picture.height;
		this.image = this.canvas.getContext('2d')?.createImageData(picture.width, picture.height) ?? null;
		if (!this.image) return false;
		this.draw();
		if (this.toLand) this.arrive(this.toLand.delay, this.toLand.done);
		else this.go();
		return true;
	}

	/** What was sent of this file. Before the picture is ready this only sets the pace. */
	follow(sent: Sent): void {
		if (this.stopped || this.land || this.toLand) return;
		if (this.still) { if (sent.past !== (this.glide.shown === 1)) { this.glide.shown = sent.past ? 1 : 0; this.draw(); } return; }
		this.glide.to(aimOf(sent), performance.now());
		if (this.paint) this.go();
	}

	/** The upload is being stopped: the color runs back out. */
	drain(): void {
		if (this.land || this.still) return;
		this.stopped = true;
		this.glide.to(0, performance.now());
		this.go();
	}

	/** The message is on its way: the picture may finish, after `delay` ms. */
	arrive(delay: number, done: () => void): void {
		if (this.closed) return;
		if (!this.paint) { this.toLand = { delay, done }; return; }
		this.toLand = null;
		this.land = { from: this.glide.shown, at: performance.now() + delay, done };
		this.go();
	}

	/** `leave` keeps on the canvas what is there; otherwise its memory is given back. */
	close(leave = false): void {
		this.closed = true;
		cancelAnimationFrame(this.frame);
		this.frame = 0;
		this.paint = null;
		this.image = null;
		if (!leave) this.canvas.width = this.canvas.height = 0;
	}

	/** Frames run only while the picture moves, and a hidden tab gets none from the browser. */
	private go(): void {
		if (this.frame || this.closed || !this.paint) return;
		this.last = performance.now();
		this.frame = requestAnimationFrame(this.next);
	}

	private readonly next = (now: number): void => {
		this.frame = 0;
		if (this.closed) return;
		const ms = Math.min(100, Math.max(0, now - this.last));
		this.last = now;
		let more: boolean;
		const land = this.land;
		if (land) {
			const since = now - land.at;
			this.glide.shown = landing(land.from, Math.max(0, since));
			more = since < landingMs(land.from);
			if (!more) this.glide.shown = 1;
		} else {
			more = this.glide.step(ms);
		}
		this.skip = this.slow && !this.skip && more;
		if (!this.skip) this.draw();
		if (more) this.frame = requestAnimationFrame(this.next);
		else if (land) { this.land = null; this.stopped = true; land.done(); }
	};

	private draw(): void {
		if (!this.paint || !this.image) return;
		const began = performance.now();
		this.paint(this.image.data, this.glide.shown);
		this.canvas.getContext('2d')?.putImageData(this.image, 0, 0);
		this.slow = performance.now() - began > SLOW_MS;
	}
}
